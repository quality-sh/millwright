import unittest

from score import score


class Strict(unittest.TestCase):
    def setUp(self):
        self.rows = [dict(attemptKey=str(i), title=str(i), start=i, duration=20,
                          bodyStart=i+1, bodyEnd=i+19, status='passed', retry=0)
                     for i in range(3)]

    def rate(self, **changes):
        inputs = dict(rows=self.rows, expected=['0', '1', '2'], width=2,
                      seconds=6, exit_code=0, oom=0, verdict='passed')
        return score(**(inputs | changes))['tests_min']

    def test_multiple_waves(self):
        self.rows[-1].update(start=20, bodyStart=21, bodyEnd=39)
        self.assertEqual(self.rate(), 30)
        self.assertEqual(self.rate(oom=1), 0)
        self.assertEqual(self.rate(exit_code=1), 0)
        self.assertEqual(self.rate(expected=['1', '2', '3']), 0)
        self.assertEqual(self.rate(verdict=None), 0)
        for change in [dict(status='failed'), dict(status='skipped'), dict(retry=1),
                       dict(bodyEnd=None), dict(attemptKey='1')]:
            self.assertEqual(self.rate(rows=[self.rows[0] | change, *self.rows[1:]]), 0)

    def test_setup_overlap_does_not_count(self):
        self.rows[0]['bodyEnd'] = 2
        self.rows[1]['bodyEnd'] = 3
        self.assertEqual(self.rate(width=3), 0)


if __name__ == '__main__':
    unittest.main()
