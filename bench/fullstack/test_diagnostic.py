import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class StockDiagnostic(unittest.TestCase):
    def test_malformed_worker_timestamps_keep_the_failed_measurement(self):
        from diagnostic import measure_stock, verified
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'status.log').write_text('1.000 0.050 200 api\n')
            for records in ([{'status': 'failed'}],
                            [{'status': 'passed', 'start': []}, {'status': 'failed', 'start': 12}]):
                result = measure_stock(records, tmp, 137, 8589934592, 2, 3)
                self.assertFalse(verified(result, records))
                self.assertEqual((result['memory_peak'], result['oom_kill'], result['oom']), (8589934592, 2, 3))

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

    def test_uncorrelated_errors_do_not_disappear_on_abort(self):
        from diagnostic import measure_stock
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'status.log').write_text('1.300 0.100 500 other\n1.510 0.020 302 to_login\n')
            result = measure_stock([{'title': 'case', 'status': 'failed', 'start': 1000, 'end': 1400}],
                                   tmp, 1, 123456, 0, 0)
            self.assertFalse(result['complete'])
            self.assertEqual(result['outside'], {'to_login:302': 1})
            self.assertEqual(result['cases'][0]['http'], {'other:500': 1})

    def test_truncated_status_preserves_completed_attempts(self):
        from diagnostic import measure_stock
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'status.log').write_text('1.300 0.100 500 other\n1.510 0.')
            result = measure_stock([{'title': 'case', 'status': 'passed', 'start': 1000, 'end': 1400}],
                                   tmp, 137, 123456, 1, 1)
            self.assertFalse(result['complete'])
            self.assertTrue(result['evidence_error'])
            self.assertEqual(result['passed'], 1)
            self.assertEqual(result['cases'][0]['http'], {'other:500': 1})
            (Path(tmp) / 'status.log').unlink()
            missing = measure_stock([{'title': 'case', 'status': 'passed', 'start': 1000, 'end': 1400}],
                                    tmp, 137, 123456, 1, 1)
            self.assertFalse(missing['complete'])
            self.assertEqual(missing['passed'], 1)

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
                const after = {category:'hook', title:'After Hooks', startTime:new Date(190), duration:4};
                reporter.onTestEnd({title:'case', location:{file}}, {
                    startTime:new Date(123), duration:50, status:'failed', retry:0,
                    steps:[step, after], error, errors:[error]});
                const caught = {...step, location:{file, line:3}, error:{message:'toBeHidden'}};
                const nested = {...step, location:{file:'/tmp/helper.ts', line:2}, parent:step};
                const cleanup = {...caught, category:'hook', title:'After Hooks'};
                reporter.onTestEnd({title:'case', location:{file}}, {
                    startTime:new Date(123), duration:90000, status:'timedOut', retry:0,
                    steps:[caught, nested, cleanup], error:{message:'Test timeout of 90000ms exceeded.'}});
                const worker = {...after, title:'Worker Cleanup', startTime:new Date(225), duration:9};
                for (const steps of [[after,worker], [{...after,duration:-1}], []]) {
                    reporter.onTestEnd({title:'case',location:{file}}, {
                        startTime:new Date(123), duration:90, status:'failed', retry:0, steps, error});
                }
                reporter.onError(error);
            '''], cwd=root, capture_output=True, text=True,
                env=dict(os.environ, MW_RESULT=str(result), GITHUB_WORKSPACE=str(root)))
            self.assertEqual(run.returncode, 0, run.stderr)
            text = result.with_suffix('.events').read_text()
            self.assertNotIn('private', text + run.stderr + run.stdout)
            first, timed_out, worker, incomplete, crashed, last = map(json.loads, text.splitlines())
            self.assertEqual((first['duration'], first['end']), (50, 194))
            self.assertEqual(worker['end'], 234)
            for row in (incomplete, crashed):
                self.assertEqual(row['end'], 213)
                self.assertTrue(row['estimatedEnd'])
            self.assertEqual(first['failure'], dict(category='expect', line=40, matcher='toHaveCount',
                                                    expected=33, received=0))
            self.assertEqual(timed_out['failure'], first['failure'])
            self.assertEqual(last, {'fatal': True})

    def test_cli_rejects_contradictory_success_and_missing_measurements(self):
        from diagnostic import CATALOG
        from score import LIMITS
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / '1-stock.json'
            def run():
                return subprocess.run(['python3', '-B', Path(__file__).with_name('diagnostic.py'), tmp],
                                      capture_output=True, text=True)
            missing = run()
            self.assertNotEqual(missing.returncode, 0)
            self.assertNotIn('Traceback', missing.stderr)
            report = dict(complete=True, passed=87, total=87, peakOverlap=1, oom_kill=0, oom=0,
                          exit=0, memory_peak=50000, limits=LIMITS, relay_drained=True,
                          rss_peak_bytes={'node': 100, 'chromium': 200},
                          relay=dict(requests=87, http_5xx=0, missing_headers=0, errors={}))
            path.write_text(json.dumps(report))
            self.assertNotEqual(run().returncode, 0)
            rows = [dict(start=i * 2000, end=i * 2000 + 1500, duration=1000, title=t, status='passed', retry=0)
                    for i, t in enumerate(CATALOG)]
            raw = [{'catalog': CATALOG, 'workers': 1}, *rows, {'verdict': 'passed'}]
            path.with_suffix('.json.events').write_text(''.join(json.dumps(e)+'\n' for e in raw))
            report.update(cases=[r | dict(http={'api:200': 1}) for r in rows], outside={})
            path.write_text(json.dumps(report))
            self.assertNotEqual(run().returncode, 0)
            root = Path(tmp)
            sut = '12345678-1234-1234-1234-123456789abc'
            (root/'boot').write_text(sut)
            (root/'runner-boot').write_text(sut)
            integrity = [f'1 stock {phase} d1729c53a7f44e2e58947eb44eb896c2fb1c30b3 clean'
                         for phase in ('before', 'after')]
            (root/'integrity').write_text('\n'.join(integrity))
            self.assertNotEqual(run().returncode, 0)
            (root/'runner-boot').write_text(sut.replace('abc', 'def'))
            (root/'integrity').write_text(integrity[0])
            self.assertNotEqual(run().returncode, 0)
            (root/'integrity').write_text('\n'.join(integrity))
            self.assertEqual(run().returncode, 0)
            for change in ({'passed': 86}, {'oom_kill': 1}, {'oom': 1}, {'peakOverlap': 2}, {'exit': 137},
                           {'cases': report['cases'][:-1]}, {'outside': {'other:502': 1}}, {'limits': {}},
                           {'cases': [report['cases'][0] | {'retry': False}, *report['cases'][1:]]},
                           {'memory_peak': True}, {'oom_kill': False}, {'outside': {'api:200': 1}},
                           {'rss_peak_bytes': {}}, {'relay_drained': False},
                           {'relay': None}, {'relay': report['relay'] | {'errors': {'closed': 1}}}):
                path.write_text(json.dumps(report | change))
                invalid = run()
                self.assertNotEqual(invalid.returncode, 0)
                self.assertIn('Invalid stock diagnostic', invalid.stdout)

    def test_http_counts_use_request_start_not_the_next_test(self):
        from diagnostic import correlate
        rows = [dict(start=1000, end=3500, duration=2000), dict(start=4000, end=4500, duration=500)]
        outside = correlate(rows, ['4.100 2.000 503 api', '4.100 0.050 403 other', '3.600 0.050 200 static',
                                   '3.300 0.100 302 to_rotation', '3.600 0.100 502 other'])
        self.assertEqual(rows[0]['http'], {'api:503': 1, 'to_rotation:302': 1})
        self.assertEqual(rows[1]['http'], {'other:403': 1})
        self.assertEqual(outside, {'static:200': 1, 'other:502': 1})
        with self.assertRaises(ValueError):
            correlate(rows, ['4.100 0.050 403 /private'])

    def test_correctness_requires_the_whole_clean_catalog_and_never_earns_throughput(self):
        from diagnostic import summarize
        catalog = json.loads(Path(__file__).with_name('grafana-catalog.json').read_text())
        rows = [dict(start=i * 2000, end=i * 2000 + 1500, duration=1000, title=t, status='passed', retry=0)
                for i, t in enumerate(catalog)]
        events = [{'catalog': catalog, 'workers': 1}, *rows, {'verdict': 'passed'}]
        def check(items, oom=0):
            return summarize(items, [f'{2*i}.500 0.100 200 api' for i in range(87)], 0, oom)
        good = check(events)
        self.assertTrue(good['complete'])
        self.assertNotIn('tests_min', good)
        lines = [f'{2*i}.500 0.100 200 api' for i in range(87)]
        self.assertFalse(summarize(events, lines + ['200.100 0.050 500 api'], 0, 0)['complete'])
        self.assertFalse(summarize(events, ['0.500 0.100 200 api'], 0, 0)['complete'])
        for items in (events[:-1], events[:1] + events[2:], events[:1] + [rows[0]] + events[1:],
                      events[:-1] + [{'fatal': True}, events[-1]],
                      [events[0] | {'workers': 2}, *events[1:]]):
            self.assertFalse(check(items)['complete'])
        self.assertFalse(check(events, 1)['complete'])
        for field in ({'retry': 1}, {'status': 'skipped'}, {'status': 'failed'}, {'title': 'other'},
                      {'verdict': 'failed'}, {'failure': {'category': 'hook'}},
                      {'duration': 0}, {'end': 3000}, {'end': None}):
            self.assertFalse(check([events[0], rows[0] | field, *events[2:]])['complete'])
        catalog[0] = rows[0]['title'] = 'replacement'
        self.assertFalse(check(events)['complete'])
