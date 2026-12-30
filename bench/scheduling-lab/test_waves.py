import unittest

import waves


class WaveTest(unittest.TestCase):
    def test_intercept_only_control_learns_one_log_ratio_after_second_wave(self):
        rows = [waves.Attempt(1, 101, 100, 0, True),
                waves.Attempt(102, 502, 400, 0, True),
                waves.Attempt(503, 1303, 800, 0, True)]
        result = waves.replay(rows, 1)
        self.assertEqual(result['warm']['mae_ms'].get('bias'), 150)
        self.assertEqual(result['correctable_starts'], 1)

    def test_completion_requires_receipt_not_worker_time(self):
        events = [
            dict(total=2, workers=1, received=0),
            dict(attemptKey='x', title='a', slot=0, begin=1, received=1, retry=0),
            dict(attemptKey='x', title='a', slot=0, start=2, received=20, duration=10,
                 bodyStart=3, bodyEnd=11, status='passed', retry=0),
            dict(attemptKey='y', title='b', slot=0, begin=20, received=20, retry=0),
            dict(attemptKey='y', title='b', slot=0, start=21, received=40, duration=10,
                 bodyStart=22, bodyEnd=30, status='passed', retry=0),
            dict(verdict='passed', received=41),
        ]
        trace = waves.trace(events, 1, {'a': 1, 'b': 1})
        self.assertEqual(waves.replay(trace, 1)['cold']['count'], 2)
        events[3]['title'] = events[4]['title'] = 'a'
        with self.assertRaisesRegex(ValueError, 'catalog'):
            waves.trace(events, 1, {'a': 1, 'b': 1})

    def test_fails_closed_on_partial_results(self):
        row = dict(valid=True, total=192, completed=192, catalog=192, passed=192, oom_kill=0,
                   peakOverlap=64, body_peak=64, retries=0, complete_intervals=True,
                   skipped=0, W=64, verdict='passed', exit=0, elapsed_s=120)
        self.assertEqual(waves.valid_rate(row, 192), 96)
        for change in [dict(completed=64), dict(passed=191), dict(catalog=64), dict(oom_kill=1),
                       dict(body_peak=63), dict(peakOverlap=63), dict(valid=False)]:
            self.assertEqual(waves.valid_rate(row | change, 192), 0)

    def test_only_completed_successes_inform_starts(self):
        events = [
            waves.Attempt(1, 100, 90, 0, True),
            waves.Attempt(2, 50, 45, 1, False),
            waves.Attempt(60, 90, 25, 1, False),
            waves.Attempt(100, 200, 95, 1, True),
            waves.Attempt(101, 250, 140, 0, True),
        ]
        result = waves.replay(events, 2)
        self.assertEqual(result['cold']['count'], 2)
        self.assertEqual(result['warm']['count'], 1)
        self.assertEqual(result['warm']['mae_ms']['median'], 50)
        self.assertEqual(result['failures'], 2)

    def test_unfinished_work_cannot_change_a_prediction(self):
        def run(last):
            return waves.replay([waves.Attempt(1, 101, 100, 0, True),
                                 waves.Attempt(2, 900, last, 1, False),
                                 waves.Attempt(102, 400, 200, 0, True)], 2)
        self.assertEqual(run(40)['warm'], run(800)['warm'])

    def test_slot_and_median_use_distinct_histories(self):
        result = waves.replay([waves.Attempt(1, 101, 100, 0, True),
                               waves.Attempt(1, 301, 300, 1, True),
                               waves.Attempt(302, 402, 100, 0, True)], 2)
        self.assertEqual(result['warm']['mae_ms']['slot'], 0)
        self.assertEqual(result['warm']['wape']['median'], 1)
        self.assertEqual(result['warm']['mae_ms']['ema'], 60)

    def test_ridge_updates_using_training_features(self):
        model = waves.Ridge()
        x = [1., 0., 0., 0., 0.]
        self.assertEqual(model.predict(x), 0)
        model.update(x, 1)
        self.assertAlmostEqual(model.predict(x), .5)
        model.update(x, 1)
        self.assertAlmostEqual(model.predict(x), 2/3)
        self.assertEqual(model.predict([0., 1., 0., 0., 0.]), 0)

    def test_reports_no_warm_estimate_for_one_burst(self):
        single = waves.replay([waves.Attempt(1, 101, 100, 0, True)], 1)
        self.assertEqual(single['cold']['mae_ms']['median'], 400)
        self.assertEqual(single['warm'], {'count': 0})
