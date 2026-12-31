import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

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
                       sqlite=f'{5*i+4:064x}', mysql=f'{5*i+5:064x}', php=f'{i+1:032x}')
        (root / f'{cell}.ready').write_text(json.dumps(receipt))
        (root / f'{cell}.observed').write_text(f"{receipt['site']}\n{receipt['php']}\n")


class FreshState(unittest.TestCase):
    def test_same_boot_is_not_an_isolated_pair(self):
        from fresh import verify
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_receipts(root)
            (root / 'runner-boot').write_text((root / 'boot').read_text())
            with self.assertRaises(ValueError):
                verify(root)

    @patch.dict(os.environ, GITHUB_RUN_ATTEMPT='3', GITHUB_RUN_ID='123')
    @patch('fresh.time.sleep', side_effect=AssertionError('unexpected wait'))
    @patch('fresh.Path.read_text', return_value='1234')
    @patch('fresh.os.kill')
    def test_last_completion_can_arrive_with_done_but_intermediate_cannot(self, kill, read, sleep):
        from fresh import wait_for_peer
        for reset, cell in [('1', '16-isolated'), ('0', '128-rust')]:
            with patch.dict(os.environ, MW_RESET_CHECK=reset), \
                    patch('fresh.artifact_names', return_value=[f'complete-3-{cell}', 'done-3']):
                wait_for_peer('app', cell)
        with patch('fresh.artifact_names', return_value=['complete-3-16-stock', 'done-3']):
            with self.assertRaises(RuntimeError):
                wait_for_peer('app', '16-stock')
        kill.side_effect = ProcessLookupError()
        with self.assertRaises(ProcessLookupError):
            wait_for_peer('app', '16-stock')

    def test_failed_peer_stops_runner_without_waiting_for_deadline(self):
        from fresh import wait_for_peer
        jobs = dict(jobs=[dict(name='app-host', status='completed', conclusion='failure')])
        with patch.dict(os.environ, GITHUB_RUN_ATTEMPT='1', GITHUB_RUN_ID='123'), \
                patch('fresh.subprocess.check_output', side_effect=['', json.dumps(jobs)]), \
                patch('fresh.time.sleep', side_effect=AssertionError('unexpected wait')):
            with self.assertRaisesRegex(RuntimeError, 'app-host failed'):
                wait_for_peer('runner', '32-stock')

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
                           {'grafana': ''}, {'php': first['php']}, {'php': ''}):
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
            check_reset(root)
            for cell in ('16-stock', '16-isolated'):
                observed = root / f'{cell}.observed'
                lines = observed.read_text()
                observed.unlink()
                with self.assertRaises(FileNotFoundError):
                    check_reset(root)
                observed.write_text(lines.splitlines()[0])
                with self.assertRaises(ValueError):
                    check_reset(root)
                observed.write_text(lines)
            check_reset(root)
            (root / '16-stock.observed').write_text(lines)
            with self.assertRaises(ValueError):
                check_reset(root)

    def test_peer_wait_recovers_from_one_api_error_with_bounded_calls(self):
        from fresh import wait_for_peer
        clock = [0]
        calls = []
        def advance(seconds):
            clock[0] += seconds
        def query(command, **kwargs):
            calls.append(command)
            if len(calls) == 1:
                raise subprocess.CalledProcessError(1, command)
            if any('/jobs' in arg for arg in command):
                return '{"jobs":[]}'
            if clock[0] >= 420 and any('name=complete-7-32-stock' in arg for arg in command):
                return 'complete-7-32-stock\n'
            return ''
        with patch.dict(os.environ, GITHUB_RUN_ATTEMPT='7', GITHUB_RUN_ID='123'), \
                patch('fresh.time.monotonic', lambda: clock[0]), patch('fresh.time.sleep', advance), \
                patch('fresh.subprocess.check_output', query), patch('fresh.os.kill'), \
                patch('fresh.Path.read_text', return_value='1234'):
            wait_for_peer('app', '32-stock')
        self.assertLess(len(calls), 60)
        self.assertTrue(all('--paginate' not in args for args in calls))

    def test_matrix_steps_match_the_scored_schedule_exactly(self):
        import re
        action = Path(__file__).resolve().parents[2] / '.github/actions/fullstack-matrix/action.yml'
        self.assertEqual(re.findall(r'cell: ([\w-]+)', action.read_text()),
                         [f'{w}-{arm}' for w, arms in schedule() for arm in arms])
