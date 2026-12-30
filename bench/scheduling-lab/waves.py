"""Chronological replay of independent Millwright attempt streams."""
import argparse
import json
import math
import os
import tempfile
from collections import Counter, deque
from pathlib import Path
from statistics import median
from time import perf_counter_ns
from typing import NamedTuple

from replay import check, peak


class Attempt(NamedTuple):
    start: int
    end: int
    duration: int
    slot: int
    passed: bool


def dot(a, b):
    return sum(i * j for i, j in zip(a, b))


def clip(value):
    return min(math.log(4), max(-math.log(4), value))


class Ridge:
    """Recursive least squares with identity initial precision and no decay."""
    def __init__(self):
        self.weights = [0.] * 5
        self.inverse = [[float(i == j) for i in range(5)] for j in range(5)]

    def predict(self, x):
        return dot(self.weights, x)

    def update(self, x, y):
        v = [dot(row, x) for row in self.inverse]
        denominator = 1 + dot(x, v)
        error = y - self.predict(x)
        for i, row in enumerate(self.inverse):
            gain = v[i] / denominator
            self.weights[i] += gain * error
            for j, value in enumerate(v):
                row[j] -= gain * value


def summarize(rows):
    if not rows:
        return {'count': 0}
    total = sum(ms for ms, _ in rows)
    errors = {key: sum(abs(p[key] - ms) for ms, p in rows) for key in rows[0][1]}
    return dict(count=len(rows), mae_ms={k: e / len(rows) for k, e in errors.items()},
                wape={k: e / total for k, e in errors.items()})


def replay(attempts, width, samples=(), timing=None):
    model = Ridge()
    recent = deque(maxlen=width)
    slots, active = {}, {}
    scored = {'cold': [], 'warm': []}
    ema = None
    points = sorted((at, is_end, i) for i, a in enumerate(attempts)
                    for at, is_end in ((a.start, False), (a.end, True)))
    cursor = failures = 0
    fitted = correctable = 0
    residual_sum = 0.
    memory_at_start = []
    start_ns = perf_counter_ns()
    for at, is_end, i in points:
        a = attempts[i]
        if not is_end:
            while cursor < len(samples) and samples[cursor]['at'] < at:
                cursor += 1
            if cursor:
                memory_at_start.append(samples[cursor - 1]['memory'])
            base = median(recent) if recent else 500
            slot = slots.get(a.slot, base)
            ages = [at - t for t, _, _ in active.values()]
            x = [1., min(1., len(ages) / width), len(slots) / width,
                 clip(math.log1p(median(ages) / base)) if ages else 0.,
                 clip(math.log(slot / base))]
            prediction = dict(median=base, slot=slot, ema=ema or base,
                              bias=base * math.exp(residual_sum / (1 + fitted)),
                              ridge=base * math.exp(clip(model.predict(x))))
            correctable += int(fitted > 0)
            active[i] = (at, x if recent else None, prediction)
            continue
        _, x, prediction = active.pop(i)
        if not a.passed:
            failures += 1
            continue
        scored['warm' if x else 'cold'].append((a.duration, prediction))
        if x:
            residual = clip(math.log(a.duration / prediction['median']))
            model.update(x, residual)
            residual_sum += residual
            fitted += 1
        recent.append(a.duration)
        slots[a.slot] = a.duration
        ema = .7 * ema + .3 * a.duration if ema else a.duration

    if timing is not None:
        done_ns = perf_counter_ns()
        with tempfile.TemporaryFile() as f:
            payload = json.dumps(dict(ridge=vars(model), slots=slots, ema=ema, recent=list(recent),
                                      bias=[residual_sum, fitted]),
                                 separators=(',', ':')).encode()
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        timing.update(state_bytes=len(payload), loop_us=(done_ns - start_ns) / 1000,
                      persist_us=(perf_counter_ns() - done_ns) / 1000)
    return dict(failures=failures, correctable_starts=correctable, starts_with_sample=len(memory_at_start),
                median_memory_at_start=median(memory_at_start) if memory_at_start else None,
                **{key: summarize(rows) for key, rows in scored.items()})


def trace(events, width, catalog):
    check(events and events[0].get('total') == sum(catalog.values())
          and events[0]['workers'] == width and events[-1].get('verdict') == 'passed',
          'incomplete run')
    check(all(a['received'] <= b['received'] for a, b in zip(events, events[1:])),
          'reporter clock reversed')
    starts = [e for e in events if 'begin' in e]
    ends = [e for e in events if 'status' in e]
    check(Counter(e['title'] for e in starts) == Counter(e['title'] for e in ends) == catalog,
          'unexpected catalog')
    by_key = {e['attemptKey']: e for e in ends}
    check(len(by_key) == len(ends) and set(by_key) == {e['attemptKey'] for e in starts},
          'missing or duplicate key')
    check(peak([(e['start'], e['start'] + e['duration']) for e in ends]) == width
          and peak([(e['bodyStart'], e['bodyEnd']) for e in ends]) == width, 'wrong overlap')
    attempts = []
    for start in starts:
        e = by_key[start['attemptKey']]
        check(e['retry'] == start['retry'] == 0 and e['status'] == 'passed'
              and start['title'] == e['title'] and 0 <= start['slot'] == e['slot'] < width
              and e['received'] > start['received'] and e['duration'] > 0
              and e['bodyStart'] < e['bodyEnd'], 'bad interval')
        attempts.append(Attempt(start['received'], e['received'], e['duration'], e['slot'], True))
    return attempts


def valid_rate(row, expected):
    if (row['valid'] and row['exit'] == row['oom_kill'] == row['retries'] == row['skipped'] == 0
            and row['complete_intervals'] and row['verdict'] == 'passed'
            and row['W'] == row['peakOverlap'] == row['body_peak']
            and row['total'] == row['completed'] == row['catalog'] == row['passed'] == expected):
        return 60 * expected / row['elapsed_s']
    return 0


def shadow(folder):
    def read(name):
        return (folder / name).read_text().strip()

    check(read('commit') == '02441cbe406c9ed51fbab903aea55099577d6b77', 'unexpected build')
    check(read('boot') and read('bench-boot') and read('boot') != read('bench-boot'), 'VM split')
    check(read('image.txt') == 'grafana/grafana-oss@sha256:'
          'd8ea37798ccc41061a62ab080f2676dda6bf7815558499f901bdb0f533a456fb', 'Grafana image')
    scale = 'invalid credentials should return an error'
    mixed = {scale: 64, 'valid credentials should return a 200 status code': 64,
             'valid credentials should display a success alert on the page': 64}
    matrix = [(w, arm, mode) for w in (32, 64, 128) for arm in 'BC'
              for mode in (('default', 'stock') if arm == 'B' else ('stock', 'default'))]
    matrix.extend((w, 'C', 'waves') for w in (8, 32, 64, 128))
    for w, arm, mode in matrix:
        name = f'{w}-{arm}-{mode}'
        catalog = mixed if mode == 'waves' else {scale: w}
        summary = dict(name=name, valid_tests_min=0)
        try:
            row = json.loads(read(name + '.json'))
            summary.update({k: row[k] for k in ('passed', 'completed', 'peakOverlap', 'body_peak',
                                                'memory_peak', 'oom_kill', 'elapsed_s', 'exit')})
            check((row['arm'], row['W']) == (arm, w)
                  and row['suite'] == ('waves' if mode == 'waves' else 'scale')
                  and row['deadlines'] == ('default' if mode == 'default' else 'stock'),
                  'arm mismatch')
            check(row['chromium'] == '151.0.7922.34' and row['playwright'] == '1.62.1', 'versions')
            events = [json.loads(line) for line in read(name + '.json.events').splitlines()]
            failed = [e for e in events if 'status' in e and e['status'] != 'passed']
            summary['setup_failures'] = sum('bodyStart' not in e for e in failed)
            summary['diagnostics'] = Counter(
                ('body' if 'bodyStart' in e else 'setup') + ':' +
                e.get('diagnostic', {}).get('kind', 'unknown') + ':' +
                e.get('diagnostic', {}).get('operation', 'unknown') for e in failed)
            rate = valid_rate(row, sum(catalog.values()))
            check(rate > 0 and math.isclose(row['tests_min'], rate), 'invalid benchmark')
            attempts = trace(events, w, catalog)
            if mode == 'waves':
                samples = json.loads(read(name + '.samples'))
                check(samples and all(a['at'] <= b['at'] and a['cpu_us'] <= b['cpu_us']
                                      for a, b in zip(samples, samples[1:])), 'invalid samples')
                timing = {}
                summary['scores'] = replay(attempts, w, samples, timing)
                summary['prototype'] = timing
            summary['valid_tests_min'] = rate
        except (OSError, ValueError, KeyError, IndexError, TypeError) as exc:
            summary['excluded'] = str(exc)
        yield summary


def legacy(root):
    for app, run in [('grafana', 52183879126), ('miniflux', 52102576965)]:
        folder = root / f'oss-bench-{app}-default-virtual-{run}'
        summary = json.loads((folder / 'results.json').read_text())
        check(summary['meta']['targetApp'] == app, 'archive project')
        for row in summary['rows']:
            if row['arm'] != 'millwright':
                continue
            w = row['workers']
            path = folder / f'steps-millwright-w{w}.json'
            tests = json.loads(path.read_text())['tests']
            check(row['strictPass'] and row['oomKills'] == 0 and row['peakSource'] == 'memory.peak'
                  and len(tests) == len(set(summary['suite']['ids'])) == row['uniquePassed']
                  and {t['id'] for t in tests} == set(summary['suite']['ids'])
                  and all(t['retry'] == 0 and t['status'] == 'passed' and t['duration'] > 0
                          and t['start'] < t['end'] for t in tests), f'incomplete {path}')
            check(peak([(t['start'], t['end']) for t in tests]) == row['peakActive'] == w,
                  f'overlap {path}')
            attempts = [Attempt(t['start'], t['end'], t['duration'], t['parallelIndex'], True)
                        for t in tests]
            timing = {}
            yield dict(app=app, run=run, W=w, memory_peak=row['peakBytes'], oom_kill=row['oomKills'],
                       peakOverlap=row['peakActive'], scores=replay(attempts, w, timing=timing),
                       prototype=timing)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', choices=('legacy', 'shadow'))
    parser.add_argument('archive', type=Path)
    args = parser.parse_args()
    load = legacy if args.source == 'legacy' else shadow
    print(json.dumps(list(load(args.archive)), indent=2, allow_nan=False))
