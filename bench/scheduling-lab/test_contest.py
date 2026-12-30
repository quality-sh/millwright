import unittest
from dataclasses import asdict
from discovery import Program
from contest import decode, summarize, interval, compete
from simulator import World, Job


class ContestTest(unittest.TestCase):
    def test_decoded_program_keeps_branch_priority(self):
        p = Program((('cpu', True, .7, 'hold'), ('memory', True, .3, 'halve')), 'add', 2)
        self.assertEqual(decode(asdict(p)), p)
        self.assertEqual(decode(asdict(p)).decide({'cpu': .8, 'memory': .4}), 'hold')

    def test_summary_counts_double_failures_and_asymmetric_pairs(self):
        def row(a, b):
            def item(rate):
                return dict(rate=rate, reason='ok' if rate else 'timeout', changes=1)
            return dict(best=10, policies=dict(full=item(a), baseline=item(b)))
        rows = [row(10, 5), row(0, 0), row(0, 10), row(10, 0)]
        out = summarize(rows)
        self.assertEqual(out['full']['utility'], 1.)
        self.assertEqual(out['baseline']['changes'], 4)
        self.assertEqual(out['baseline']['vs_full']['throughput_ratio'], 2.)
        self.assertEqual(out['baseline']['vs_full']['baseline_only'], 1)

    def test_paired_uncertainty_keeps_groups_and_pairing(self):
        self.assertEqual(interval([[1., 1.], [-1., -1.]]), [0., 0.])

    def test_all_policies_include_fatal_startup(self):
        w = World(1, 1, 1000, 100, 100, 1, actual_memory=6)
        jobs = [Job(1, 1, 1)]*15
        p = Program((), 'grow', 1)
        row = compete(w, jobs, {'full': p, 'reduced': p, 'seed': p}, {}, {})
        self.assertEqual(row['best'], 0)
        self.assertGreaterEqual(len(row['policies']), 12)
        for result in row['policies'].values():
            self.assertEqual(result['reason'], 'memory')
            self.assertEqual(result['rate'], 0.)
