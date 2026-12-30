from dataclasses import replace
import unittest

from simulator import World, Job, run
from joint import Dispatcher, Hint, BASE, GREEDY, workload
from synthesis import profiles


class JointTests(unittest.TestCase):
    def test_evaluation_lengths_fit_the_available_workload(self):
        templates = profiles()
        for seed in range(120000,120050):
            _,jobs,hints = workload(templates,seed,'clustered')
            self.assertEqual(len(hints),len(jobs))
            self.assertIn(len(jobs),(72,96,120))

    def setUp(self):
        self.world = World(1, 3, 1024, 40, 40, 60)
        self.jobs = [Job(.5,1,.25)]*4

    def test_reorder_respects_locks_dependencies_and_original_ids(self):
        hints = [Hint(0, True, lock=1),Hint(1, True, lock=1),
                 Hint(2, False, after=0),Hint(3, False)]
        rows = []
        d = Dispatcher(GREEDY,hints,1)
        r = run(self.world,self.jobs,3,dispatch=d,trace=rows)
        self.assertEqual(r.reason,'ok')
        self.assertEqual(sorted(t['id'] for t in rows),list(range(4)))
        by_id = {t['id']:t for t in rows}
        self.assertEqual(by_id[3]['start'],0)
        self.assertGreaterEqual(by_id[1]['start'],by_id[0]['end'])
        self.assertGreaterEqual(by_id[2]['start'],by_id[0]['end'])

    def test_fifo_identity_and_no_observation_of_future_duration(self):
        hints = [Hint(i,i<2) for i in range(4)]
        d = Dispatcher(BASE,hints,1)
        self.assertEqual(run(self.world,self.jobs,2,dispatch=d),run(self.world,self.jobs,2))
        first = []
        for tail in (self.jobs[-1],replace(self.jobs[-1],cpu=10)):
            trace = []
            run(self.world,self.jobs[:-1]+[tail],2,dispatch=Dispatcher(GREEDY,hints,1),trace=trace)
            first.append(sorted(r['id'] for r in trace if r['start']==0))
        self.assertEqual(first,[[0,2],[0,2]])

    def test_blocked_queue_and_repeat_admission_fail_closed(self):
        hints = [Hint(i,False,after=(i+1)%4) for i in range(4)]
        with self.assertRaisesRegex(ValueError,'blocked'):
            run(self.world,self.jobs,2,dispatch=Dispatcher(BASE,hints,1))
        d = Dispatcher(BASE,[Hint(i,False) for i in range(4)],1)
        d.pick = lambda *args: 0
        with self.assertRaisesRegex(ValueError,'pending'):
            run(self.world,self.jobs,2,dispatch=d)
