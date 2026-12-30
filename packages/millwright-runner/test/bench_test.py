import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

with patch.dict(os.environ, BENCH_CGROUP='.', W='2', ARM='B', MW_RESULT='test.json'):
    from bench import measure


class Bench(unittest.TestCase):
    def test_shadow_does_not_certify_unreached_concurrency(self):
        with patch.object(measure, 'arm', 'D'), patch.object(measure, 'w', 64):
            samples = [dict(active=12, target_workers=14)]
            self.assertFalse(measure.concurrency_ok(dict(peakOverlap=12, body_peak=10), samples))

    def test_drain(self):
        with patch.object(measure, 'read', side_effect=['1', '2', '']) as read:
            measure.drain()
            self.assertEqual(read.call_count, 3)
        with patch.object(measure, 'read', return_value='1'), patch.object(
                measure.time, 'monotonic', side_effect=[0, 6]):
            with self.assertRaises(TimeoutError):
                measure.drain()

    def test_cache(self):
        self.assertFalse(measure.cached({'hit': 0, 'bytes_saved': 3}))
        self.assertFalse(measure.cached({'hit': 1, 'bytes_saved': 0}))
        self.assertTrue(measure.cached({'hit': 1, 'bytes_saved': 3}))

    def test_reused_slot(self):
        with tempfile.TemporaryDirectory() as d:
            measure.file = Path(d) / 'test.json'
            rows = [dict(slot=i % 2, attemptKey=i, begin=start, duration=10,
                         bodyStart=start+1, bodyEnd=start+9, status='passed')
                    for i, start in enumerate([1, 2, 20])]
            Path(str(measure.file)+'.events').write_text('\n'.join(map(json.dumps, rows)))
            result = measure.summarize(40)
            self.assertEqual((result['full_ms'], result['body_full_ms']), (9, 7))
