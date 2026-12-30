import unittest
from unittest.mock import patch

from simulator import World, Job
from study import replay_policy, summarize


class StudyTest(unittest.TestCase):
    def test_ceiling_allows_recovery_but_never_exceeds_first_advice(self):
        world = World(1, 10, 1000, 100, 100, 60, actual_memory=1.5)
        jobs = [Job(.1, .1, .1)]*50
        with patch('study.advice', side_effect=[(4, .1), (2, .1)] + [(7, .1)]*8) as advice:
            row = replay_policy(world, jobs, {}, {4: 100.}, ceiling=True)
        self.assertEqual(row['reason'], 'ok')
        self.assertEqual([call.args[1].target for call in advice.call_args_list][:4], [2, 4, 2, 4])

    def test_a_later_cap_can_fail_without_relabelling_the_first_choice(self):
        world = World(1, 10, 1000, 100, 100, 60, actual_memory=1.5)
        jobs = [Job(.1, .1, .1)]*50
        with patch('study.advice', side_effect=[(2, .1), (7, .8)]):
            row = replay_policy(world, jobs, {}, {2: 123., 7: 0.})
        self.assertEqual(row['reason'], 'memory')
        self.assertEqual(row['changes'], 1)
        self.assertEqual(row['decisions'], 2)
        self.assertAlmostEqual(row['hold_brier'], .01)

    def test_no_pilot_failure_stays_in_denominator(self):
        world = World(1, 2, 1000, 100, 10, 1)
        row = replay_policy(world, [Job(2, 2, 2)]*20, {}, {})
        summary = summarize([{'keep': row, 'student': row, 'best': row}])
        self.assertEqual(summary['student']['failures'], 1)
        self.assertIsNone(summary['student']['hold_brier'])
        self.assertEqual(summary['student']['decisions'], 0)
