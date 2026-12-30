import unittest
from dataclasses import replace

from simulator import Job, World, run, Aimd


class SimulatorTest(unittest.TestCase):
    def test_feedback_only_while_queued_and_no_peeking_at_future_work(self):
        first, second = [], []
        jobs = [self.job] * 32
        def capture(log):
            def policy(view):
                log.append(view)
                return 1 if len(log) == 1 else 2
            return policy
        run(self.world, jobs, 2, policy=capture(first))
        run(self.world, jobs[:20]+[replace(self.job, delay=10)]*12, 2, policy=capture(second))
        self.assertEqual([x.done for x in first], [2, 10, 18, 26])
        self.assertEqual(first[:3], second[:3])
        self.assertNotEqual(first[-1], second[-1])
        self.assertEqual([x.target for x in first], [2, 1, 2, 2])
        self.assertTrue(all(x.queued > 0 for x in first))

    def test_feedback_cannot_exceed_guard_or_starve_queue(self):
        jobs = [self.job]*32
        huge = run(self.world, jobs, 2, policy=lambda view: 999)
        zero = run(self.world, jobs, 2, policy=lambda view: 0)
        self.assertEqual((huge.target, zero.target), (self.world.limit, 1))
        self.assertEqual((huge.reason, zero.reason), ('ok', 'ok'))

    def test_repeated_constant_decision_matches_single_cap(self):
        jobs = [replace(self.job, cpu=1+i%3) for i in range(40)]
        a = run(self.world, jobs, 2, multiplier=2)
        b = run(self.world, jobs, 2, policy=lambda view: 4)
        self.assertEqual(a, b)

    def setUp(self):
        self.job = Job(cpu=2, delay=1, service=1)
        self.world = World(cores=1, servers=1, ram=1024, base=100, per_job=100, timeout=60)

    def test_only_busy_stages_share_capacity(self):
        jobs = [self.job] * 2
        self.assertAlmostEqual(run(self.world, jobs, 1).elapsed, 8)
        # Two identical jobs: CPU takes 4s, network 1s and app 2s.
        self.assertAlmostEqual(run(self.world, jobs, 2).elapsed, 7)
        other = replace(self.world, cores=2)
        self.assertAlmostEqual(run(other, jobs, 2).elapsed, 5)
        self.assertAlmostEqual(run(replace(other, servers=2), jobs, 2).elapsed, 4)

    def test_fractional_quota_and_mid_service_shock(self):
        self.assertAlmostEqual(run(replace(self.world, cores=.5), [self.job], 1).elapsed, 6)
        # Service starts at 2s. Half of it runs at half speed.
        world = replace(self.world, change_at=2.5, after_servers=.5)
        self.assertAlmostEqual(run(world, [self.job], 1).elapsed, 4.5)

    def test_deadline_per_attempt_and_fail_closed(self):
        self.assertAlmostEqual(run(replace(self.world, timeout=4), [self.job]*2, 1).rate, 15)
        failure = run(replace(self.world, timeout=4), [self.job]*2, 2)
        self.assertEqual((failure.reason, failure.rate), ('timeout', 0))
        oom = run(replace(self.world, ram=250), [self.job]*2, 2)
        self.assertEqual((oom.reason, oom.rate), ('memory', 0))

    def test_shrinking_drains_completes_all_jobs_once(self):
        jobs = [self.job, replace(self.job, delay=4), self.job, self.job, self.job]
        rows = []
        result = run(self.world, jobs, 2, multiplier=.5, trace=rows)
        self.assertEqual(result.reason, 'ok')
        self.assertEqual(sorted(r['id'] for r in rows), list(range(5)))
        self.assertEqual(result.target, 1)
        self.assertGreaterEqual(rows[-1]['start'], max(r['end'] for r in rows[:-1]))

    def test_common_prefix_cannot_see_unstarted_jobs(self):
        a = run(self.world, [self.job]*8, 2, multiplier=.5)
        b = run(self.world, [self.job]*4 + [replace(self.job, cpu=10)]*4, 2, multiplier=2)
        self.assertEqual(a.features, b.features)
        self.assertTrue(a.features)
        self.assertNotEqual(a.elapsed, b.elapsed)

    def test_memory_guard_bounds_advice(self):
        result = run(self.world, [self.job]*20, 2, multiplier=8)
        self.assertEqual(result.target, 7)
        self.assertLessEqual(result.peak_mib, .85 * self.world.ram)

    def test_contention_applies_to_active_work_not_the_requested_cap(self):
        world = replace(self.world, cores=32, servers=32, ram=8192, contention=.05)
        self.assertAlmostEqual(run(world, [self.job]*8, 32).elapsed, 4)
        self.assertAlmostEqual(run(world, [self.job]*16, 32).elapsed, 4.1)

    def test_memory_underestimate_can_break_an_otherwise_valid_run(self):
        world = replace(self.world, ram=850, actual_memory=1.3)
        self.assertEqual(world.limit, 6)
        result = run(world, [self.job]*10, 2, multiplier=4)
        self.assertEqual(result.reason, 'memory')
        self.assertEqual(result.peak_mib, 880)
        self.assertEqual(result.rate, 0)

    def test_aimd_excludes_first_job_and_cools_down(self):
        policy = Aimd()
        policy.complete(0, 100)
        for _ in range(4):
            policy.complete(0, 1)
        policy.complete(0, 3)
        self.assertEqual(policy.sample(1., 8, 8, .2, .4), 4)
        self.assertEqual(policy.sample(1.25, 4, 4, .2, .4), 4)
        self.assertEqual(policy.sample(2.5, 4, 4, .2, .4), 2)
