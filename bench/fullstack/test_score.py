import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from score import score


class Strict(unittest.TestCase):
    def test_browser_debug_stderr_cannot_leak_into_the_report(self):
        arm = Path(__file__).with_name('arm.sh').read_text()
        script = arm[arm.index('redact()'):arm.index('node "${args[@]}"')]
        run = subprocess.run(['bash', '-c', script + '\nredact'], check=True, text=True,
                             env=dict(os.environ, GRAFANA_ADMIN_PASSWORD='password'),
                             input='pw:browser [FATAL:file.cc:1] private-url\nerror password\n',
                             capture_output=True)
        self.assertEqual(run.stdout, 'error ***\n')

    def test_workflow_rejects_missing_or_invalid_cells_after_collecting_results(self):
        with tempfile.TemporaryDirectory() as tmp:
            def run():
                return subprocess.run(['python3', Path(__file__).with_name('score.py'), tmp],
                                      capture_output=True, text=True)

            for width in (16, 32, 64):
                for arm in ('stock', 'isolated', 'packed', 'chromedriver', 'rust'):
                    path = Path(tmp) / f'{width}-{arm}.json'
                    row = dict(arm=arm, W=width, valid=True, tests_min=5, passed=width, total=width,
                               relay=dict(requests=50, http_5xx=0, missing_headers=0, errors={}),
                               peakOverlap=width, body_peak=width, memory_peak=123456, oom_kill=0)
                    path.write_text(json.dumps(row))
            missing = run()
            self.assertNotEqual(missing.returncode, 0)
            for arm in ('chromedriver', 'rust'):
                self.assertIn(f'| 128 | {arm} | Missing', missing.stdout)
                path = Path(tmp) / f'128-{arm}.json'
                row = row | dict(arm=arm, W=128, passed=128, total=128, peakOverlap=128, body_peak=128)
                path.write_text(json.dumps(row))
            self.assertEqual(run().returncode, 0)
            for relay in (None, {}, row['relay'] | {'requests': 0}, row['relay'] | {'requests': True},
                          row['relay'] | {'missing_headers': 1}, row['relay'] | {'http_5xx': 1},
                          row['relay'] | {'errors': {'connect_timeout': 1}}):
                path.write_text(json.dumps(row | dict(relay=relay)))
                self.assertNotEqual(run().returncode, 0)
            path.write_text(json.dumps(row | dict(body_peak=127)))
            self.assertNotEqual(run().returncode, 0)
            path.write_text(json.dumps(row | dict(valid=False, tests_min=0, oom_kill=1)))
            failed = run()
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn('123456', failed.stdout)
            self.assertIn('0 valid tests/min', failed.stdout)
            path.unlink()
            self.assertNotEqual(run().returncode, 0)

    def test_reporter_preserves_disconnect_cause_and_secondary_error(self):
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            result = Path(tmp) / 'report'
            subprocess.run(['node', '-e', '''
                const Reporter = require('./bench/fullstack/reporter.cjs');
                const errors = [{message:'page.close: '.repeat(80) + 'browser has been closed'},
                                {message:'close: ' + process.env.GRAFANA_ADMIN_PASSWORD + '\\nprivate'}];
                new Reporter().onTestEnd({title:'case', location:{file:'case.ts'}},
                                         {status:'failed', error:errors[0], errors});
            '''], cwd=root, check=True, env=dict(os.environ, GITHUB_WORKSPACE=str(root),
                                               MW_RESULT=str(result), GRAFANA_ADMIN_PASSWORD='secret'))
            row = json.loads(result.with_suffix('.events').read_text())
            self.assertIn('browser has been closed', row['error'])
            self.assertLessEqual(len(row['error']), 240)
            self.assertEqual(row['secondary'], ['close: ***'])

    def test_reporter_redacts_failures_before_truncation(self):
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            result = Path(tmp) / 'report'
            secret = 'private-password'
            run = subprocess.run(['node', '-e', '''
                const Reporter = require('./bench/fullstack/reporter.cjs');
                const reporter = new Reporter();
                const error = {message: 'x'.repeat(230) + process.env.GRAFANA_ADMIN_PASSWORD + ' more\\ndetails'};
                reporter.onTestEnd({title:'case', location:{file:'case.ts'}}, {status:'failed', error, errors:[]});
                reporter.onError(error);
                reporter.onError(undefined);
            '''], cwd=root, capture_output=True, text=True, check=True,
                env=dict(os.environ, GITHUB_WORKSPACE=str(root), MW_RESULT=str(result),
                         GRAFANA_ADMIN_PASSWORD=secret))
            rows = result.with_suffix('.events').read_text().splitlines()
            attempt = json.loads(rows[0])
            self.assertEqual(attempt['errors'], 1)
            self.assertNotIn(secret, run.stderr + ''.join(rows))
            self.assertNotIn('private', attempt['error'])
            self.assertLessEqual(len(attempt['error']), 240)
            self.assertNotIn('\n', attempt['error'])

    def test_crashed_stock_cannot_replace_reference(self):
        from score import expected_catalog
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog = [str(i) for i in range(87)]
            (root / 'catalog.json').write_text(json.dumps(catalog))
            expected = expected_catalog(root, 'stock', [])
            self.assertEqual(score([], expected, 1, 1, 137, 1, None)['tests_min'], 0)
            rows = [dict(attemptKey=name, title=name, start=i, duration=1,
                         bodyStart=i, bodyEnd=i+1, status='passed') for i, name in enumerate(catalog)]
            for arm in ('isolated', 'packed'):
                expected = expected_catalog(root, arm, catalog)
                self.assertEqual(score(rows, expected, 1, 60, 0, 0, 'passed')['tests_min'], 87)
            self.assertEqual(json.loads((root / 'catalog.json').read_text()), catalog)

    def test_literal_nginx_token(self):
        from relay import nginx_token
        token = 'abc$foo"\\$http_host${var}$$'
        encoded = nginx_token(token)
        self.assertNotIn('$foo', encoded)
        self.assertNotIn('$http_host', encoded)
        self.assertEqual(json.loads(encoded).replace('${dollar}', '$'), token)

    def test_relay_evidence_is_closed_on_missing_or_partial_records(self):
        from relay import evidence
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertIsNone(evidence(root))
            (root / 'relay-errors.log').write_text('upstream timed out while connecting to upstream secret\n')
            (root / 'responses.log').write_text('200 0.100\n502')
            self.assertIsNone(evidence(root))
            (root / 'responses.log').write_text('200 0.100\n504 -\n499 -\n')
            self.assertEqual(evidence(root), {'requests': 3, 'http_5xx': 0, 'missing_headers': 1,
                                              'errors': {'connect_timeout': 1}})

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
