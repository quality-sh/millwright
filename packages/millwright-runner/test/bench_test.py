import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

with patch.dict(os.environ, BENCH_CGROUP='.', W='2', ARM='B', MW_RESULT='test.json'):
    from bench import measure


class Bench(unittest.TestCase):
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

    @patch.dict(os.environ, MW_SUITE='joint')
    def test_matched_catalog_separate_from_requested_width(self):
        with tempfile.TemporaryDirectory() as d, patch.object(measure, 'file', Path(d) / 'test.json'):
            rows = [dict(total=3, workers=2, keys=['0','1','2'])]
            for i in range(3):
                rows.append(dict(slot=i % 2, attemptKey=str(i), begin=i*20, duration=10,
                                 bodyStart=i*20+1, bodyEnd=i*20+9, status='passed'))
            rows.append(dict(verdict='passed'))
            path = Path(str(measure.file)+'.events')
            path.write_text('\n'.join(map(json.dumps, rows)))
            result = measure.summarize(100, 3)
            self.assertTrue(result['complete_intervals'])
            self.assertEqual(result['total'], 3)
            self.assertEqual(result['peakOverlap'], 1)
            self.assertFalse(measure.qualified(result, 0, 0, True))
            rows[2].update(begin=4, bodyStart=5, bodyEnd=13)
            path.write_text('\n'.join(map(json.dumps, rows)))
            result = measure.summarize(100, 3)
            self.assertTrue(measure.qualified(result, 0, 0, True))
            self.assertFalse(measure.qualified(result, 0, 1, True))
            rows[3]['attemptKey'] = 'wrong'
            path.write_text('\n'.join(map(json.dumps, rows)))
            self.assertFalse(measure.summarize(100, 3)['complete_intervals'])
