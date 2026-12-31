import unittest
from types import SimpleNamespace

import productive as p


def reading(now, done, width, **changes):
    fields = dict(now=now, done=done, target=width, active=width, limit=32,
                  cpu=.4, age=.05, memory=.35)
    return SimpleNamespace(**(fields | changes))


class ProductiveTest(unittest.TestCase):
    def test_replay_distinguishes_rollback_from_a_safety_cut(self):
        from productive_live import replay
        samples = [dict(ms=t, passed=done, total=total, active=active, cpu=.4,
                        memory=mem, age=.1, target=target)
                   for t, done, total, active, mem, target in
                   [(6000, 4, 12, 4, .4, 5), (14000, 9, 32, 5, .4, 4),
                    (15000, 10, 36, 4, .8, 2)]]
        trace = dict(arm='F', initial=4, cores=4, samples=samples)
        self.assertEqual(replay(trace, 32), dict(changes=3, rollbacks=1))
        trace['arm'] = 'H'
        with self.assertRaisesRegex(ValueError, 'target'):
            replay(trace, 32)

    def test_back_out_a_losing_probe_but_keep_genuine_gains(self):
        for done, expected in [(12, 8), (16, 13)]:
            c = p.Feedback(p.Rule())
            self.assertEqual(c.step(reading(6, 6, 8), 24), 10)
            # The second window has slower completions in both cases.
            self.assertEqual(c.step(reading(12, done, 10), 24 + (done-6)*6), expected)

    def test_one_quiet_tick_cannot_hide_a_busy_window(self):
        c = p.Feedback(p.Rule())
        c.step(reading(5, 0, 8, cpu=1), 0)
        self.assertEqual(c.step(reading(6, 6, 8, cpu=.35), 24), 8)

    def test_safety_preempts_learning_and_drain_blocks_growth(self):
        c = p.Feedback(p.Rule())
        self.assertEqual(c.step(reading(6, 0, 8), 0), 8)
        self.assertEqual(c.step(reading(7, 0, 8, memory=.8), 0), 4)
        self.assertEqual(c.step(reading(14, 8, 4, active=5), 30), 4)
        self.assertEqual(c.step(reading(15, 8, 4, age=.6), 30), 2)

    def test_failures_score_zero_and_time_dominates_overlap(self):
        def score(ok, wall, duration):
            return p.reward(dict(rate=int(ok), elapsed_s=wall, mean_s=duration), (100, 5))
        self.assertEqual(score(False, 5, 1), 0)
        self.assertGreater(score(True, 100, 5), score(True, 104, 11))
        self.assertGreater(score(True, 100, 5), score(True, 100, 11))
        self.assertGreater(score(True, 90, 6), score(True, 100, 5))
