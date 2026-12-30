import unittest
from dataclasses import replace
from random import Random

from simulator import Aimd, Job, World, run, Sample
from discovery import Controller, Program, evolve, utility, sensors


class SearchTest(unittest.TestCase):
    sample = Sample(1, 0, 20, 4, 4, 4, 12, .9, .5, .4, .2, 1, .1, 4)

    def test_gates_dominate_proposals(self):
        p = Controller(Program((), 'double', 3))
        self.assertEqual(p(self.sample), 4)
        self.assertEqual(p(self.sample._replace(now=2, done=1)), 8)
        self.assertEqual(p(self.sample._replace(now=3, done=2)), 4)
        self.assertEqual(p(self.sample._replace(now=4, active=7, memory=.9)), 2)
        self.assertEqual(p(self.sample._replace(now=8, active=6, done=3)), 4)
        self.assertEqual(p(self.sample._replace(now=9, target=8, done=3)), 12)
        self.assertEqual(p(self.sample._replace(now=13, target=8, done=3)), 8)

    def test_delayed_signals_cannot_delay_emergency_or_reuse_future_readings(self):
        ctl = Controller(Program((('stall', True, .3, 'halve'),), 'hold', 1), lag=2)
        self.assertEqual(ctl(self.sample), 4)
        self.assertEqual(ctl(self.sample._replace(now=2, memory=.8)), 2)
        self.assertEqual(ctl(self.sample._replace(now=3, stall=0)), 2)

    def test_marginal_uses_adjacent_windows_and_requires_occupancy_change(self):
        def get(area):
            window = [self.sample._replace(now=i, done=n, occupied_seconds=a)
                      for i, n, a in [(1, 0, 4), (6, 5, 14), (11, 15, area)]]
            return sensors(window)['marginal']
        self.assertIsNone(get(24))
        self.assertAlmostEqual(get(34), .5)

    def test_ranking_includes_failures_and_all_static_failures(self):
        self.assertEqual(utility(0, 10), 0)
        self.assertEqual(utility(10, 0), 2)
        self.assertEqual(utility(200, 10), 2.2)
        self.assertEqual(utility(0, 0), 0)

    def test_reduced_search_is_reproducible_and_cannot_use_pressure_channels(self):
        def search():
            return evolve(Random(731), False, lambda p: .5 if p.default == 'grow' else .2)
        pool = search()
        self.assertEqual(pool, search())
        self.assertGreater(len(pool), 50)
        for p in pool:
            self.assertLessEqual(len(p.rules), 5)
            self.assertFalse({r[0] for r in p.rules} & {'stall','remote','request_age','marginal'})


class SensorTest(unittest.TestCase):
    world = World(1, 2, 1024, 100, 100, 60)

    def test_packed_requires_completion_for_growth_and_drain_guard_keeps_emergency(self):
        a = Aimd(packed=True, drain=True)
        self.assertEqual(a.sample(.25, 4, 4, .1, .2), 4)
        a.complete(0, .4)
        self.assertEqual(a.sample(.5, 4, 4, .1, .2), 5)
        self.assertEqual(a.sample(.75, 5, 5, .1, .2), 5)
        self.assertEqual(a.sample(1., 4, 5, .99, .2), 4)
        self.assertEqual(a.sample(1.25, 4, 5, .99, .79), 2)

    def test_observe_before_completion_and_drain_without_cancelling(self):
        views, trace = [], []
        result = run(self.world, [Job(2, 1, 1)]*6, 2, trace=trace,
                     control=lambda v: views.append(v) or 1)
        self.assertEqual(result.reason, 'ok')
        self.assertEqual([r['id'] for r in trace], list(range(6)))
        self.assertEqual((views[0].now, views[0].done, views[0].active), (1, 0, 2))
        self.assertEqual((views[0].cpu, views[0].stall), (1, 1))
        self.assertEqual((views[2].target, views[2].active, views[2].waiting), (1, 2, 2))
        self.assertEqual(views[2].request_age, 1/60)
        self.assertEqual(trace[2]['start'], trace[1]['end'])

    def test_timed_policy_sees_no_future_costs_and_cannot_bypass_limit(self):
        a, b = [], []
        jobs = [Job(2, 1, 1)]*20
        def capture(out):
            return lambda v: out.append(v) or 999
        result = run(self.world, jobs, 2, control=capture(a))
        run(self.world, jobs[:-1]+[replace(jobs[-1], delay=100)], 2, control=capture(b))
        self.assertEqual(a[:5], b[:5])
        self.assertEqual(result.peak_mib, self.world.memory(self.world.limit))
        self.assertTrue(all(v.queued > 0 for v in a))

    def test_monitor_without_adjustments_preserves_work_and_time(self):
        jobs = [Job(.12*i, .3, .4) for i in range(1, 31)]
        base = run(self.world, jobs, 2)
        observed = run(self.world, jobs, 2, control=lambda v: v.target)
        self.assertAlmostEqual(base.elapsed, observed.elapsed)
        self.assertEqual(base.reason, observed.reason)
