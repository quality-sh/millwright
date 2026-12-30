import unittest
from envelope import oracle, fold_predictions, dispatch
from simulator import Job, World


class EnvelopeTest(unittest.TestCase):
    def test_incomplete_work_cannot_improve_elapsed_time(self):
        runs = [dict(round=r, name=n, width=w, order=list(range(6)), elapsed_ms=10,
                     including_context_ms=20, decision_ms=.01, results=[])
                for r in range(6) for w in (2,3)
                for n in ('fifo','shuffle','source','longest','greedy','planned')]
        with self.assertRaises(ValueError):
            dispatch(runs)

    def test_exact_enumeration_accounts_for_cpu_sharing_and_hard_width(self):
        w = World(1, 4, 400, 100, 100, 100)
        cpu = Job(4, 0, .01)
        wait = Job(.01, 4, .01)
        result = oracle(w, [cpu, cpu, wait, wait], 3)
        self.assertEqual(result['evaluated'], 48)
        self.assertEqual(result['width'], 2)
        self.assertLess(result['elapsed'], 8.1)
        self.assertGreater(result['fifo'], 12)

    def test_hold_out_entire_files_and_ignore_held_out_labels(self):
        rows = [('a', [1], 10), ('a', [2], 20), ('b', [1], 40), ('c', [4], 100)]
        before = fold_predictions(rows)
        rows[1] = ('a', [2], 500)
        after = fold_predictions(rows)
        self.assertEqual(len(before), 4)
        self.assertEqual(before[:2], after[:2])
        self.assertNotEqual(before[2:], after[2:])
