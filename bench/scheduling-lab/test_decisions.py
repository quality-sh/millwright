import unittest
from dataclasses import replace

from decisions import candidates, collect, scenario
from simulator import Job, World, View
from synthesis import profiles


class DecisionTest(unittest.TestCase):
    def test_duplicate_effective_caps_are_one_choice(self):
        view = View(10, 4, 96, 4, 4, 6, (0.,)*11)
        self.assertEqual(list(candidates(view)), [2, 4, 6])

    def test_failures_supply_only_risk_labels(self):
        world = World(1, 1, 8192, 100, 10, 5)
        jobs = [Job(.2, .1, .2)] * 20
        jobs[10] = replace(jobs[10], delay=10)
        row = collect(world, jobs, 0, 1)
        self.assertIsNotNone(row)
        self.assertTrue(all(y['failure'] == 1 and y['speed'] is None for y in row['labels']))
        self.assertAlmostEqual(sum(y['weight'] for y in row['labels']), 1.)

    def test_later_labels_use_remaining_time_not_pilot_time(self):
        world = World(1, 8, 8192, 100, 10, 200)
        jobs = [Job(.01, 1, .01)] * 40
        row = collect(world, jobs, 1, 1)
        self.assertGreater(row['done'], world.initial)
        self.assertEqual(max(y['speed'] for y in row['labels']), 1.)
        self.assertLess(row['labels'][0]['speed'], .2)

    def test_augmentation_changes_job_shape_not_mean_work_or_hardware(self):
        args = profiles(), 'train', 20001
        world, jobs, _ = scenario(*args, augment=False)
        other, varied, shape = scenario(*args, augment=True, force='dashboards')
        self.assertEqual(world, other)
        self.assertEqual(shape, 'dashboards')
        self.assertNotEqual(jobs, varied)
        def work(items):
            return sum(j.cpu+j.delay+j.service for j in items)
        self.assertAlmostEqual(work(jobs), work(varied))
        with self.assertRaises(ValueError):
            scenario(*args, augment=True, force='panels')

    def test_no_decision_if_pilot_already_failed(self):
        world = World(2, 8, 8192, 100, 10, 1)
        self.assertIsNone(collect(world, [Job(1, 2, 1)]*20, 0, 1))
