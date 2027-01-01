import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from score import expected_catalog, score, score_events
from test_fresh import seed_receipts


def report(arm, width):
    web = arm in ('stock', 'packed', 'isolated')
    catalog = expected_catalog(arm, width)
    events = [dict(catalog=catalog, workers=width) if web else dict(catalog=catalog)]
    for i, title in enumerate(catalog):
        start = i // width * 50
        if web:
            events.append(dict(attemptKey=str(i), begin=start, retry=0, slot=i % width))
        else:
            driver = '151.0.7922.34' if arm == 'chromedriver' else 'millwright-webdriver'
            events.append(dict(browser='151.0.7922.34', driver=driver, slot=str(i), fatal=False))
        row = dict(attemptKey=str(i), title=title, start=start, end=start+50, duration=50,
                   bodyStart=start+1, bodyEnd=start+49, retry=0, status='passed')
        if web:
            row['slot'] = i % width
        events.append(row)
    return events + [dict(verdict='passed')]


def write_cell(root, arm, width):
    events = report(arm, width)
    path = root / f'{width}-{arm}.json'
    path.with_suffix('.json.events').write_text(''.join(json.dumps(e) + '\n' for e in events))
    row = score_events(events, arm, width, 60, 0, 0)
    row.update(arm=arm, W=width, memory_peak=123456, oom_kill=0, oom=0, cpu_s=12,
               limits={'memory.max': '8589934592', 'memory.swap.max': '0', 'cpu.max': '400000 100000'},
               rss_peak_bytes={'node': 100, 'chromium': 200},
               relay=dict(requests=50, http_5xx=0, missing_headers=0, errors={}))
    path.write_text(json.dumps(row))
    return path, row


class Strict(unittest.TestCase):
    def test_real_playwright_reports_worker_hook_times(self):
        from score import events
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            (path / 'hooks.spec.cjs').write_text('''
                const { test, expect } = require('@playwright/test');
                test.beforeAll(() => {});
                for (const n of [1, 2]) test(`check ${n}`, () => expect(n).toBeGreaterThan(0));
            ''')
            subprocess.run(['node', root / 'node_modules/@playwright/test/cli.js', 'test', '--workers=1',
                            '--reporter', root / 'bench/fullstack/reporter.cjs'], cwd=path, check=True,
                           env=dict(os.environ, GITHUB_WORKSPACE=str(root), MW_RESULT=str(path/'report'),
                                    NODE_PATH=str(root/'node_modules')))
            rows = [r for r in events(path / 'report.events') if 'status' in r]
            self.assertEqual(len(rows), 2)
            self.assertLessEqual(rows[0]['end'], rows[1]['start'])
            for row in rows:
                self.assertGreaterEqual(row['end'], row['start'])

    def test_worker_end_is_independent_of_delayed_reporter_delivery(self):
        from score import events
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            result = Path(tmp) / 'report'
            subprocess.run(['node', '-e', '''
                const Reporter = require('./bench/fullstack/reporter.cjs');
                const reporter = new Reporter();
                const cases = require('./bench/fullstack/grafana-catalog.json').map((name, id) => ({
                    id, location: {file: name.slice(0, name.indexOf(':'))}, title: name.slice(name.indexOf(':')+1)
                }));
                reporter.onBegin({workers:16}, {allTests:()=>cases});
                for (const test of cases) {
                    const t = Math.floor(test.id / 16) * 50;
                    const before = {title:'Before Hooks',category:'hook',startTime:new Date(t),duration:1};
                    const after = {title:'After Hooks',category:'hook',startTime:new Date(t+49),duration:1};
                    const result = {startTime:new Date(t),duration:40,retry:0,parallelIndex:test.id%16,
                                    steps:[before,after],status:'passed'};
                    reporter.onTestBegin(test,result);
                    reporter.onStepEnd(test,result,before);
                    reporter.onStepBegin(test,result,after);
                    reporter.onStepEnd(test,result,after);
                    reporter.onTestEnd(test,result);
                }
                reporter.onEnd({status:'passed'});
            '''], cwd=root, check=True, env=dict(os.environ, GITHUB_WORKSPACE=str(root), MW_RESULT=str(result)))
            rows = events(result.with_suffix('.events'))
            self.assertTrue(score_events(rows, 'stock', 16, 1, 0, 0)['valid'])
            self.assertEqual([e['end'] for e in rows if 'status' in e][:17], [50]*16 + [100])

    def test_reject_invalid_evidence_without_losing_the_cell(self):
        records = report('stock', 16)
        for index, change in [(0, {'catalog': None}), (2, {'attemptKey': []}), (2, {'end': None}),
                              (2, {'duration': None}), (2, {'duration': float('inf')}),
                              (2, {'retry': False}), (2, {'bodyStart': True}), (2, {'slot': False}),
                              (2, {'end': 51}), (2, {'start': float('nan')})]:
            with self.subTest(change=change):
                changed = records.copy()
                changed[index] = records[index] | change
                self.assertEqual(score_events(changed, 'stock', 16, 1, 0, 0)['tests_min'], 0)
        for elapsed in (.2, True, float('inf')):
            self.assertFalse(score_events(records, 'stock', 16, elapsed, 0, 0)['valid'])
        records = report('rust', 16)
        del records[2]['end']
        self.assertFalse(score_events(records, 'rust', 16, 1, 0, 0)['valid'])

    def test_report_reader_rejects_non_json_numbers(self):
        from score import events
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'events'
            for token in ('NaN', 'Infinity', '-Infinity'):
                path.write_text('{"duration":' + token + '}\n')
                self.assertEqual(events(path), [dict(corrupt=True)])

    def test_post_end_mutation_and_missing_begin_are_invalid(self):
        records = report('stock', 16)
        for update in (dict(title=records[2]['title']), dict(end=50), dict(bodyStart=1)):
            changed = [*records[:-1], dict(attemptKey='0', slot=0, **update), records[-1]]
            self.assertFalse(score_events(changed, 'stock', 16, 1, 0, 0)['valid'])
        records[1]['begin'] = None
        self.assertFalse(score_events(records, 'stock', 16, 1, 0, 0)['valid'])

    def test_same_slot_attempt_overlap_below_global_peak(self):
        records = report('stock', 16)
        records[2 + 2*64]['end'] = 251
        self.assertFalse(score_events(records, 'stock', 16, 1, 0, 0)['valid'])

    def test_stock_duration_can_exclude_time_inside_the_observed_attempt(self):
        records = report('stock', 16)
        for event in records:
            if 'duration' in event:
                event['duration'] = 40
                event['bodyEnd'] = event['start'] + 45
        self.assertTrue(score_events(records, 'stock', 16, 1, 0, 0)['valid'])
        records[2]['end'] = records[2]['bodyEnd'] - 1
        self.assertFalse(score_events(records, 'stock', 16, 1, 0, 0)['valid'])

    def test_same_worker_cannot_count_as_two_overlapping_bodies(self):
        records = report('packed', 16)
        records[3]['slot'] = 0
        self.assertFalse(score_events(records, 'packed', 16, 1, 0, 0)['valid'])

    def test_substituting_a_case_in_both_discovery_and_results_is_not_a_pass(self):
        for arm in ('stock', 'isolated', 'packed', 'chromedriver', 'rust'):
            events = report(arm, 16)
            events[0]['catalog'][0] = events[2]['title'] = 'replacement'
            with self.subTest(arm=arm):
                self.assertEqual(score_events(events, arm, 16, 1, 0, 0)['tests_min'], 0)

    def test_each_driver_slot_requires_a_matching_browser_and_case(self):
        events = report('rust', 32)
        self.assertTrue(score_events(events, 'rust', 32, 1, 0, 0)['valid'])
        for change in ({'slot': '1'}, {'browser': '151.0.7922.35'}, {'driver': '151.0.7922.34'}):
            changed = [events[0], events[1] | change, *events[2:]]
            self.assertFalse(score_events(changed, 'rust', 32, 1, 0, 0)['valid'])
        events[2]['title'], events[4]['title'] = events[4]['title'], events[2]['title']
        self.assertFalse(score_events(events, 'rust', 32, 1, 0, 0)['valid'])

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
                    write_cell(Path(tmp), arm, width)
            missing = run()
            self.assertNotEqual(missing.returncode, 0)
            for arm in ('chromedriver', 'rust'):
                self.assertIn(f'| 128 | {arm} | Missing', missing.stdout)
                path, row = write_cell(Path(tmp), arm, 128)
            self.assertNotEqual(run().returncode, 0, 'A complete matrix requires fresh SUT evidence')
            seed_receipts(Path(tmp))
            integrity = Path(tmp) / 'integrity'
            grafana = 'd1729c53a7f44e2e58947eb44eb896c2fb1c30b3'
            selenium = '5d6a42f373ed5860ff89811d0e0a039ae3aacd24'
            from score import schedule
            lines = [f'{width} {arm} {phase} {selenium if arm in ("chromedriver", "rust") else grafana} clean'
                     for width, arms in schedule() for arm in arms for phase in ('before', 'after')]
            integrity.write_text('\n'.join(lines))
            for summary in Path(tmp).glob('*.json'):
                result = json.loads(summary.read_text())
                result['site'] = json.loads(summary.with_suffix('.ready').read_text())['site']
                summary.write_text(json.dumps(result))
            row = json.loads(path.read_text())
            self.assertEqual(run().returncode, 0)
            for changed in (lines[:-1], lines[:1] + lines, [line.replace(selenium, grafana) for line in lines]):
                integrity.write_text('\n'.join(changed))
                self.assertNotEqual(run().returncode, 0)
            integrity.write_text('\n'.join(lines))
            raw = path.with_suffix('.json.events')
            original = raw.read_text()
            raw.unlink()
            self.assertNotEqual(run().returncode, 0, 'Missing per-attempt reports must invalidate summary-only passes')
            raw.write_text(original.replace('"passed"', '"failed"', 1))
            self.assertNotEqual(run().returncode, 0)
            raw.write_text(original)
            for change in ({'limits': {}}, {'exit': 1}, {'tests_min': 999}, {'retries': 1}, {'oom': 2},
                           {'cpu_s': float('inf')}, {'memory_peak': True}, {'oom_kill': False},
                           {'site': 'a' * 64}):
                path.write_text(json.dumps(row | change))
                self.assertNotEqual(run().returncode, 0)
            for relay in (None, {}, row['relay'] | {'requests': 0}, row['relay'] | {'requests': True},
                          row['relay'] | {'http_5xx': False},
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
            self.assertNotIn('| 87.00 |', failed.stdout)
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
        crash = score_events([], 'stock', 16, 1, 137, 1)
        self.assertEqual((crash['tests_min'], crash['total']), (0, 87))
        for arm in ('isolated', 'packed'):
            self.assertEqual(score_events(report(arm, 16), arm, 16, 60, 0, 0)['tests_min'], 87)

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
        self.rows = [dict(attemptKey=str(i), title=str(i), start=i, end=i+20, duration=20,
                          bodyStart=i+1, bodyEnd=i+19, status='passed', retry=0)
                     for i in range(3)]

    def rate(self, **changes):
        inputs = dict(rows=self.rows, expected=['0', '1', '2'], width=2,
                      seconds=6, exit_code=0, oom=0, verdict='passed')
        return score(**(inputs | changes))['tests_min']

    def test_multiple_waves(self):
        self.rows[-1].update(start=20, bodyStart=21, bodyEnd=39, end=40)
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
