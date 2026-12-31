import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class StockDiagnostic(unittest.TestCase):
    def test_early_abort_retains_resource_evidence_without_relay_or_discovery(self):
        from diagnostic import measure_stock
        with tempfile.TemporaryDirectory() as tmp:
            for contents in (None, 'broken'):
                if contents:
                    (Path(tmp) / 'status.log').write_text(contents)
                data = measure_stock([], Path(tmp), 137, 8589934592, 2, 3)
                self.assertFalse(data['complete'])
                self.assertEqual((data['memory_peak'], data['oom_kill'], data['oom']), (8589934592, 2, 3))
                self.assertEqual(data['total'], 87)

    def test_failure_evidence_contains_counts_and_location_without_error_text(self):
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            result = Path(tmp) / 'case'
            run = subprocess.run(['node', '-e', r'''
                const Reporter = require('./bench/fullstack/diagnostic.cjs');
                const reporter = new Reporter();
                const file = '/tmp/e2e-playwright/panels-suite/gauge.spec.ts';
                const error = {message: 'Error: expect(locator).toHaveCount(expected) failed\n' +
                    'Expected: \x1b[32m33\x1b[39m\nReceived: 0\nhttps://private.example/secret',
                    stack: 'password private', location: {file, line: 40, column: 35}};
                const step = {category: 'expect', title: 'expect.toHaveCount private', error,
                              location: error.location, steps: []};
                reporter.onTestEnd({title:'case', location:{file}}, {
                    startTime:new Date(123), duration:50, status:'failed', retry:0,
                    steps:[step], error, errors:[error]});
                const caught = {...step, location:{file, line:3}, error:{message:'toBeHidden'}};
                const nested = {...step, location:{file:'/tmp/helper.ts', line:2}, parent:step};
                const cleanup = {...caught, category:'hook', title:'After Hooks'};
                reporter.onTestEnd({title:'case', location:{file}}, {
                    startTime:new Date(123), duration:90000, status:'timedOut', retry:0,
                    steps:[caught, nested, cleanup], error:{message:'Test timeout of 90000ms exceeded.'}});
                reporter.onError(error);
            '''], cwd=root, capture_output=True, text=True,
                env=dict(os.environ, MW_RESULT=str(result), GITHUB_WORKSPACE=str(root)))
            self.assertEqual(run.returncode, 0, run.stderr)
            text = result.with_suffix('.events').read_text()
            self.assertNotIn('private', text + run.stderr + run.stdout)
            first, timed_out, last = map(json.loads, text.splitlines())
            self.assertEqual(first['failure'], dict(category='expect', line=40, matcher='toHaveCount',
                                                    expected=33, received=0))
            self.assertEqual(timed_out['failure'], first['failure'])
            self.assertEqual(last, {'fatal': True})

    def test_cli_rejects_contradictory_success_and_missing_measurements(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / '1-stock.json'
            def run():
                return subprocess.run(['python3', '-B', Path(__file__).with_name('diagnostic.py'), tmp],
                                      capture_output=True, text=True)
            missing = run()
            self.assertNotEqual(missing.returncode, 0)
            self.assertNotIn('Traceback', missing.stderr)
            report = dict(complete=True, passed=87, total=87, peakOverlap=1, oom_kill=0, oom=0,
                          exit=0, memory_peak=50000, relay=dict(requests=500, http_5xx=0, missing_headers=0, errors={}))
            path.write_text(json.dumps(report))
            self.assertEqual(run().returncode, 0)
            for change in ({'passed': 86}, {'oom_kill': 1}, {'oom': 1}, {'peakOverlap': 2}, {'exit': 137},
                           {'relay': None}, {'relay': report['relay'] | {'errors': {'closed': 1}}}):
                path.write_text(json.dumps(report | change))
                self.assertNotEqual(run().returncode, 0)

    def test_http_counts_use_request_start_not_the_next_test(self):
        from diagnostic import correlate
        rows = [dict(start=1000, duration=2000), dict(start=4000, duration=500)]
        correlate(rows, ['4.100 2.000 503 api', '4.100 0.050 403 other', '3.600 0.050 200 static'])
        self.assertEqual(rows[0]['http'], {'api:503': 1})
        self.assertEqual(rows[1]['http'], {'other:403': 1})
        with self.assertRaises(ValueError):
            correlate(rows, ['4.100 0.050 403 /private'])

    def test_correctness_requires_the_whole_clean_catalog_and_never_earns_throughput(self):
        from diagnostic import summarize
        catalog = json.loads(Path(__file__).with_name('grafana-catalog.json').read_text())
        rows = [dict(start=i * 2000, duration=1000, title=t, status='passed', retry=0)
                for i, t in enumerate(catalog)]
        events = [{'catalog': catalog, 'workers': 1}, *rows, {'verdict': 'passed'}]
        def check(items, oom=0):
            return summarize(items, ['0.500 0.100 200 api'], 0, oom)
        good = check(events)
        self.assertTrue(good['complete'])
        self.assertNotIn('tests_min', good)
        for items in (events[:-1], events[:1] + events[2:], events[:1] + [rows[0]] + events[1:],
                      events[:-1] + [{'fatal': True}, events[-1]],
                      [events[0] | {'workers': 2}, *events[1:]]):
            self.assertFalse(check(items)['complete'])
        self.assertFalse(check(events, 1)['complete'])
        for field in ({'retry': 1}, {'status': 'skipped'}, {'status': 'failed'}, {'title': 'other'},
                      {'duration': 3000}):
            self.assertFalse(check([events[0], rows[0] | field, *events[2:]])['complete'])
        catalog[0] = rows[0]['title'] = 'replacement'
        self.assertFalse(check(events)['complete'])
