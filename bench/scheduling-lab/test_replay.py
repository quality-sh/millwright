import unittest

import replay


class ReplayTest(unittest.TestCase):
    def test_setup_signals_are_standalone_events_only(self):
        events = [
            dict(attemptKey='a', bodyStart=10),
            dict(attemptKey='a', bodyStart=10),
            dict(attemptKey='b', bodyStart=21),
            dict(attemptKey='c', status='passed', bodyStart=10),
        ]
        self.assertEqual(replay.cleared(events, 20), {'a'})

    def test_unequal_mix_changes_cost_and_risk(self):
        ref = replay.Prior([(True, 100, False), (False, 300, True)])
        self.assertEqual(ref.forecast(.75), (150, .25))
        self.assertEqual(ref.forecast(.25), (250, .75))

    def test_unseen_stratum_uses_overall_cost(self):
        ref = replay.Prior([(False, 100, True), (False, 300, False)])
        self.assertEqual(ref.forecast(1), (200, .5))

    def test_calibration_uses_preceding_batches_of_same_arm(self):
        model = replay.Calibration()
        self.assertEqual(model.factor('C'), 1)
        model.observe('C', 200, 100)
        self.assertAlmostEqual(model.factor('C'), 1.3)
        self.assertEqual(model.factor('B'), 1)

    def test_invalid_throughput_even_with_a_positive_archived_rate(self):
        for error in [dict(oom_kill=1), dict(passed=31), dict(peakOverlap=31),
                      dict(body_peak=31), dict(valid=False)]:
            row = dict(W=32, valid=True, passed=32, peakOverlap=32, body_peak=32,
                       oom_kill=0, tests_min=200)
            self.assertEqual(replay.rate(row | error), 0)

    def test_peak_rejects_nonoverlapping_intervals_that_touch(self):
        self.assertEqual(replay.peak([(10, 30), (30, 50), (25, 35)]), 2)

    def test_no_final_outcome_or_future_batch_leaks_into_predictions(self):
        def wave(width, start, duration):
            return dict(first=start, last=start + duration, early=16,
                        observations=[(i < 16, duration, False) for i in range(width)])

        ref = {(32, 'B'): wave(32, 1, 30000), (64, 'B'): wave(64, 90000, 40000)}
        # Intentionally insert waves out of order.
        held = {(64, 'B'): wave(64, 90000, 50000), (32, 'B'): wave(32, 1, 60000)}
        first, second = replay.compare(ref, held)
        self.assertEqual(first['duration_ms']['calibrated'], 30000)
        self.assertAlmostEqual(second['duration_ms']['calibrated'], 52000)

    def test_missing_setup_event_is_not_a_slow_setup_label(self):
        events = [
            dict(total=1, workers=1),
            dict(attemptKey='a', begin=1),
            dict(attemptKey='a', status='passed', retry=0, start=1,
                 bodyStart=100, bodyEnd=25000, duration=30000),
        ]
        row = dict(W=1, oom_kill=0, retries=0, completed=1, passed=1, peakOverlap=1, body_peak=1)
        with self.assertRaisesRegex(ValueError, 'setup events'):
            replay.batch(row, events)

    def test_late_release_with_no_body_is_not_a_pass(self):
        events = [
            dict(total=1, workers=1),
            dict(attemptKey='a', begin=1),
            dict(attemptKey='a', status='passed', retry=0, start=1, bodyEnd=25000, duration=30000),
        ]
        row = dict(W=1, oom_kill=0, retries=0, completed=1, passed=1, peakOverlap=1, body_peak=0)
        with self.assertRaisesRegex(ValueError, 'body'):
            replay.batch(row, events)


if __name__ == '__main__':
    unittest.main()
