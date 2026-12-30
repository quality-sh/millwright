import unittest
from statistics import fmean

import synthesis as s
from sensitivity import paired
from simulator import FEATURES, run


class SynthesisTest(unittest.TestCase):
    def test_success_ratio_cannot_hide_failure_pairs(self):
        summary = paired([(3, 0), (0, 4), (0, 0), (2, 4), (4, 2)])
        self.assertEqual(summary, dict(both_pass=2, both_fail=1, learned_only=1,
                                       baseline_only=1, throughput_ratio=1))
        self.assertIsNone(paired([(0, 4)])['throughput_ratio'])

    def test_calibration_reproduces_anchors_without_wider_timings(self):
        templates = s.profiles()
        self.assertEqual(len(templates), 2)
        for profile in templates:
            rows = []
            result = run(profile.world, profile.jobs, 8, trace=rows)
            self.assertEqual(result.reason, 'ok')
            self.assertAlmostEqual(fmean(r['end'] - r['start'] for r in rows), profile.seconds)
            self.assertAlmostEqual(result.peak_mib, profile.memory8)
            self.assertAlmostEqual(profile.world.base + 16 * profile.world.per_job, profile.memory16)

    def test_synthetic_regeneration_and_independent_stress_source(self):
        profiles = s.profiles()
        self.assertEqual(s.draw(profiles, 'same', 18), s.draw(profiles, 'same', 18))
        self.assertNotEqual(s.draw(profiles, 'same', 18), s.draw(profiles, 'same', 19))
        self.assertEqual(s.draw(profiles, 'tails', 42), s.draw([], 'tails', 42))
        train = {s.draw(profiles, 'same', n)[0].cores for n in range(40)}
        test = {s.draw(profiles, 'quota', n)[0].cores for n in range(40)}
        self.assertFalse(train & test)

    def test_each_action_gets_same_jobs_and_pilot(self):
        world, jobs, source = s.draw(s.profiles(), 'same', 15)
        row = s.episode(world, jobs, source)
        self.assertEqual(len(row['rates']), 5)
        self.assertEqual(len(row['features']), len(FEATURES))
        self.assertEqual(row['rates'][1], run(world, jobs, world.initial).rate)
        self.assertEqual(row['rates'], s.episode(world, jobs, source)['rates'])

    def test_preference_distinguishes_signals_and_ignores_unrecoverable_runs(self):
        def row(signal, rates):
            return dict(features=[1, signal] + [0]*(len(FEATURES)-2), rates=rates)
        training = [row(-1, [2, 1, 0, 0, 0]), row(1, [1, 2, 0, 0, 0])]
        model = s.train(training)
        self.assertEqual(model, s.train(training + [row(1, [0]*5)]))
        self.assertEqual(s.choose(model, training[0]['features']), 0)
        self.assertEqual(s.choose(model, training[1]['features']), 1)

    def test_failures_reported_even_without_a_viable_fixed_cap(self):
        rows = [dict(features=[1]*len(FEATURES), rates=[0, 2, 0, 0, 0], aimd=3),
                dict(features=[], rates=[0]*5, aimd=1)]
        report = s.score(s.train(rows), rows)
        self.assertEqual(report['recoverable'], 1)
        self.assertEqual(report['policies']['keep']['failures'], 1)
        self.assertEqual(report['policies']['keep']['mean_share'], 1)
        self.assertEqual(report['policies']['aimd']['mean_share'], 1.5)
        self.assertEqual(report['policies']['aimd']['failures'], 0)
