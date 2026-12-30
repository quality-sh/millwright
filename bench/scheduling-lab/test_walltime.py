import unittest

from simulator import Job, World, run
from walltime import comparison, outcome


class WallTimeTest(unittest.TestCase):
    def test_failed_run_has_time_but_cannot_win_by_ending_early(self):
        w = World(1, 1, 1024, 100, 100, 4)
        jobs = [Job(2, 1, 1)] * 2
        ok = outcome(run(w, jobs, 1))
        failed = outcome(run(w, jobs, 2))
        self.assertEqual(failed['elapsed_s'], 4)
        self.assertEqual(failed['rate'], 0)
        self.assertEqual(ok['elapsed_s'], 8)
        stats = comparison([(failed, ok), (ok, ok)])
        self.assertEqual(stats['both_pass'], 1)
        self.assertEqual(stats['seconds_saved'], 0)
        self.assertEqual(stats['faster'], 0)

    def test_equal_work_distinguishes_seconds_saved_from_average_speedup(self):
        def ok(seconds):
            return {'rate': 600/seconds, 'elapsed_s': seconds}
        stats = comparison([(ok(2), ok(4)), (ok(100), ok(90))])
        self.assertEqual(stats['faster'], 1)
        self.assertEqual(stats['seconds_saved'], -8)
        self.assertLess(stats['geometric_time_ratio'], 1.)
        self.assertGreater(stats['total_time_ratio'], 1.)

    def test_no_joint_success_is_not_a_zero_second_success(self):
        self.assertIsNone(comparison([({'rate': 0}, {'rate': 0})])['seconds_saved'])
