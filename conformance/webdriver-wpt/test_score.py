import unittest
from score import outcome, compare


class ScoreTest(unittest.TestCase):
    def test_previous_rust_only_pass_is_protected(self):
        import score
        cases = {'a': 'fail', 'b': 'pass'}
        self.assertEqual(compare({'a': 'fail', 'b': 'fail'}, cases), [])
        self.assertEqual(score.regressions(cases, ['b']), ['a'])
        self.assertEqual(score.regressions({'a':'pass', 'b':'pass'}, ['b']), [])

    def test_teardown_error_does_not_double_count(self):
        self.assertEqual(outcome({"setup": "passed", "call": "failed", "teardown": "failed"}), "error")

    def test_missing_teardown_is_incomplete(self):
        with self.assertRaises(ValueError):
            outcome({"setup": "passed", "call": "passed"})

    def test_equal_totals_can_hide_lost_cases(self):
        a, b = "classic/status/a.py::test_a", "classic/status/a.py::test_b"
        self.assertEqual(compare({a: "pass", b: "fail"}, {a: "skip", b: "pass"}), [a])
        with self.assertRaises(ValueError):
            compare({a: "pass"}, {b: "pass"})
