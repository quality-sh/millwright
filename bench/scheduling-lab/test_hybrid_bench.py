import unittest
from hybrid_bench import check, summary


class BenchmarkTest(unittest.TestCase):
    def test_incomplete_pairing_is_rejected_before_summarizing(self):
        row = dict(mode='fifo', phase='cold', block=0, total_ms=10, queue_ms=5,
                   scan_ms=0, persist_ms=0, planning_ms=0, decision_ms=0)
        with self.assertRaises(ValueError):
            summary([row, row])

    def test_invalid_measurements_cannot_win(self):
        row = dict(mode='hybrid', phase='warm', hit=True, width=2, tasks=[
            dict(i=0, start=0, end=2, lock='db'),
            dict(i=1, start=1, end=3, lock='db')])
        with self.assertRaises(ValueError):
            check(row, 2)
        row['tasks'][1]['lock'] = None
        row['tasks'][1]['after'] = 0
        with self.assertRaises(ValueError):
            check(row, 2)
        row['tasks'][1]['start'] = 2
        check(row, 2)
        row['tasks'][1]['i'] = 0
        with self.assertRaises(ValueError):
            check(row, 2)

    def test_cold_boot_cost_is_charged_to_the_winner(self):
        rows = [dict(mode=m, phase='cold', block=0, total_ms=t, queue_ms=q,
                     scan_ms=0, persist_ms=0, planning_ms=0, decision_ms=0)
                for m,t,q in [('fifo',100,90),('greedy',110,80),('planned',120,80),('hybrid',130,70)]]
        result = summary(rows)['cold']['hybrid']
        self.assertEqual(result['vs_fifo']['saved_ms'],-30)
        self.assertEqual(result['vs_greedy']['wins'],0)
