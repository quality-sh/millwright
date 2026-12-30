import unittest
from followup import threshold_counts


class FollowupTest(unittest.TestCase):
    def test_match_only_completed_readings_and_skip_gaps(self):
        def aimd(at, cpu):
            return dict(at=at, cmd='sample', cpu_ratio=cpu)
        def psi(at, fraction):
            return dict(at=at, interval_ms=250, stalls={'cpu_some': fraction})
        cpu = [aimd(t, .9 if t <= 1000 else .3) for t in range(250, 3001, 250)]
        stalls = [psi(t, .5 if t <= 1000 else .9) for t in range(250, 2751, 250)]
        self.assertEqual(threshold_counts(0, cpu, stalls),
                         dict(cpu_only=1, stall_only=1, missing=1))
