import json
from pathlib import Path
import tempfile
import unittest

from score import schedule


def seed_receipts(root):
    boot = '12345678-1234-1234-1234-123456789abc'
    (root / 'boot').write_text(boot + '\n')
    (root / 'runner-boot').write_text(boot.replace('abc', 'def') + '\n')
    (root / 'commit').write_text('a' * 40 + '\n')
    (root / 'attempt').write_text('123-1\n')
    cells = [f'{width}-{arm}' for width, arms in schedule() for arm in arms]
    for i, cell in enumerate(cells):
        receipt = dict(cell=cell, boot=boot, commit='a' * 40, attempt='123-1',
                       grafana=f'{5*i+1:064x}', maria=f'{5*i+2:064x}', site=f'{5*i+3:064x}',
                       sqlite=f'{5*i+4:064x}', mysql=f'{5*i+5:064x}')
        (root / f'{cell}.ready').write_text(json.dumps(receipt))


class FreshState(unittest.TestCase):
    def test_reused_or_missing_application_state_cannot_enter_a_cell(self):
        from fresh import verify
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_receipts(root)
            verify(root)
            first = json.loads((root / '16-stock.ready').read_text())
            path = root / '16-isolated.ready'
            second = json.loads(path.read_text())
            for change in ({'cell': '32-stock'}, {'boot': 'runner'}, {'commit': 'b' * 40},
                           {'attempt': '123-2'}, {'grafana': first['grafana']}, {'maria': first['maria']},
                           {'site': first['site']}, {'mysql': first['mysql']}, {'sqlite': first['sqlite']},
                           {'grafana': ''}):
                with self.subTest(change=change):
                    path.write_text(json.dumps(second | change))
                    with self.assertRaises(ValueError):
                        verify(root, through='16-isolated')
            path.unlink()
            verify(root, through='16-stock')
            with self.assertRaises(FileNotFoundError):
                verify(root)
            with self.assertRaises(ValueError):
                verify(root, through='16-fake')

    def test_abort_precedes_a_completion_marker(self):
        from fresh import peer_state
        self.assertFalse(peer_state([], 'complete-1-16-stock', 'done-1'))
        self.assertTrue(peer_state(['complete-1-16-stock', 'done-2'], 'complete-1-16-stock', 'done-1'))
        with self.assertRaises(RuntimeError):
            peer_state(['complete-1-16-stock', 'done-1'], 'complete-1-16-stock', 'done-1')

    def test_reset_check_requires_both_tunnel_observations(self):
        from fresh import check_reset
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_receipts(root)
            for cell in ('16-stock', '16-isolated'):
                with self.assertRaises(FileNotFoundError):
                    check_reset(root)
                site = json.loads((root / f'{cell}.ready').read_text())['site']
                (root / f'{cell}.observed').write_text(site)
            check_reset(root)
            (root / '16-stock.observed').write_text(site)
            with self.assertRaises(ValueError):
                check_reset(root)

    def test_matrix_steps_match_the_scored_schedule_exactly(self):
        import re
        action = Path(__file__).resolve().parents[2] / '.github/actions/fullstack-matrix/action.yml'
        self.assertEqual(re.findall(r'cell: ([\w-]+)', action.read_text()),
                         [f'{w}-{arm}' for w, arms in schedule() for arm in arms])
