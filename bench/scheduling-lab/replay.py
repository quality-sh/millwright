"""Offline forecasts for the two-VM Grafana benchmark."""

import argparse
import json
from pathlib import Path
from statistics import fmean


WIDTHS = (16, 32, 64, 128)
CHECKPOINT_MS = 20_000
REFERENCE = '0829a7dabfb3d9ddf741dd6d9051897d105c8c1d'
HOLDOUT = 'c82892d03e4732d142e265f651dd24e7ee427eb9'


def cleared(events, cutoff):
    return {e['attemptKey'] for e in events if 'status' not in e
            and 'bodyStart' in e and e['bodyStart'] <= cutoff}


class Prior:
    def __init__(self, observations):
        def means(rows):
            return fmean(r[1] for r in rows), fmean(r[2] for r in rows)

        self.duration, self.risk = means(observations)
        self.ready = means([r for r in observations if r[0]] or observations)
        self.pending = means([r for r in observations if not r[0]] or observations)

    def forecast(self, share):
        return tuple(share * a + (1 - share) * b for a, b in zip(self.ready, self.pending))


class Calibration:
    def __init__(self):
        self.factors = {}

    def factor(self, arm):
        return self.factors.get(arm, 1)

    def observe(self, arm, actual, reference):
        self.factors[arm] = .7 * self.factor(arm) + .3 * actual / reference


def rate(row):
    if not (row['valid'] and row['oom_kill'] == 0
            and row['peakOverlap'] == row['body_peak'] == row['passed'] == row['W']):
        return 0
    return row['tests_min']


def peak(intervals):
    changes = [(t, delta) for a, b in intervals for t, delta in ((a, 1), (b, -1))]
    active = maximum = 0
    for _, delta in sorted(changes):
        active += delta
        maximum = max(maximum, active)
    return maximum


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def batch(row, events):
    w = row['W']
    check(events[0] == {'total': w, 'workers': w}, 'wrong catalog')
    check(row['oom_kill'] == 0 and not row['retries'], 'OOM or retries')
    begins = [e for e in events if 'begin' in e]
    ends = [e for e in events if 'status' in e]
    keys = {e['attemptKey'] for e in begins}
    check(len(begins) == len(keys) == len(ends) == w == row['completed']
          and keys == {e['attemptKey'] for e in ends}, 'incomplete or duplicate attempts')
    check(all(e['status'] in ('passed', 'failed', 'timedOut') and e['duration'] > 0
              and e['retry'] == 0 for e in ends), 'missing outcome or retry')
    check(sum(e['status'] == 'passed' for e in ends) == row['passed'], 'pass count mismatch')
    intervals = [(e['start'], e['start'] + e['duration']) for e in ends]
    check(peak(intervals) == row['peakOverlap'] == w, 'attempt overlap mismatch')
    check(all('bodyStart' in e or e['status'] != 'passed' for e in ends),
          'passed without a body interval')
    bodies = [(e['bodyStart'], e['bodyEnd']) for e in ends if 'bodyStart' in e]
    check(peak(bodies) == row['body_peak'], 'body overlap mismatch')
    check(cleared(events, float('inf')) == {e['attemptKey'] for e in ends if 'bodyStart' in e},
          'setup events unavailable or inconsistent')

    first = min(e['begin'] for e in begins)
    cutoff = first + CHECKPOINT_MS
    if w != 16:
        check(max(a for a, _ in intervals) <= cutoff < min(b for _, b in intervals)
              and max(e['begin'] for e in begins) <= cutoff, 'checkpoint outside first wave')
    early = cleared(events, cutoff)
    observations = [(e['attemptKey'] in early, e['duration'],
                     e['status'] != 'passed' and 'bodyStart' not in e) for e in ends]
    return dict(first=first, last=max(b for _, b in intervals),
                dispatch_span_ms=max(e['begin'] for e in begins) - first,
                early=len(early), prebody_failures=sum(r[2] for r in observations),
                prebody_timeouts=sum('bodyStart' not in e and
                                     e.get('diagnostic', {}).get('kind') == 'Timeout' for e in ends),
                observations=observations)


def load(folder, commit):
    def read(name):
        return (folder / name).read_text().strip()

    check(read('commit') == commit, 'unexpected commit')
    check(read('boot') and read('bench-boot') and read('boot') != read('bench-boot'), 'VM split')
    rows = {}
    audit = []
    for w in WIDTHS:
        for arm in 'BC':
            name = f'{w}-{arm}.json'
            row = json.loads(read(name))
            check((row['arm'], row['W'], row['suite']) == (arm, w, 'scale'), name)
            check((row['playwright'], row['chromium']) == ('1.62.1', '151.0.7922.34'), 'versions')
            info = {k: row[k] for k in ('arm', 'W', 'peakOverlap', 'body_peak', 'memory_peak',
                                        'oom_kill', 'passed', 'valid')}
            info['valid_tests_min'] = rate(row)
            audit.append(info)
            try:
                events = [json.loads(line) for line in read(name + '.events').splitlines()]
                sample = batch(row, events)
            except (OSError, ValueError, KeyError, IndexError) as exc:
                info['excluded'] = str(exc)
                info['valid_tests_min'] = 0
                continue
            info.update({k: sample[k] for k in ('dispatch_span_ms', 'early', 'prebody_failures',
                                                'prebody_timeouts')})
            rows[w, arm] = sample
    return rows, audit


def compare(reference, holdout):
    model = Calibration()
    scores = []
    last = 0
    for key in sorted(holdout, key=lambda k: holdout[k]['first']):
        if key not in reference:
            continue
        w, arm = key
        current = holdout[key]
        check(current['first'] > last, 'overlapping calibration data')
        last = current['last']
        prior = Prior(reference[key]['observations'])
        scale = model.factor(arm)
        share = current['early'] / w
        duration, risk = prior.forecast(share)
        times = dict(history=prior.duration, calibrated=scale * prior.duration,
                     setup=duration, combined=scale * duration)
        risks = dict(history=prior.risk, pending=1 - share, setup=risk)
        observed = Prior(current['observations'])
        if w != 16:
            scores.append(dict(W=w, arm=arm, duration_ms=times, risk=risks,
                               actual_ms=observed.duration, actual_risk=observed.risk))
        model.observe(arm, observed.duration, prior.duration)
    return scores


def errors(scores, field, actual):
    return {k: fmean(abs(s[field][k] - s[actual]) for s in scores) for k in scores[0][field]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('reference', type=Path)
    parser.add_argument('holdout', type=Path, nargs='?')
    args = parser.parse_args()
    reference, audit = load(args.reference, REFERENCE)
    report = dict(reference=REFERENCE, reference_audit=audit)
    if args.holdout:
        check((args.reference / 'image.txt').read_text() == (args.holdout / 'image.txt').read_text(),
              'Grafana image changed')
        held, held_audit = load(args.holdout, HOLDOUT)
        scores = compare(reference, held)
        report.update(holdout=HOLDOUT, holdout_audit=held_audit, batches=scores)
        if len(held) == len(reference) == len(WIDTHS) * 2:
            report['duration_mae_ms'] = errors(scores, 'duration_ms', 'actual_ms')
            report['risk_mae'] = errors(scores, 'risk', 'actual_risk')
    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
