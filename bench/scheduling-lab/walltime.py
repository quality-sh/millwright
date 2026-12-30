"""Paired elapsed time on equal queues. Failures cannot win by stopping early."""
import gzip
import json
from collections import Counter
from dataclasses import replace
from statistics import geometric_mean, median, quantiles

from decisions import scenario
from simulator import run
from synthesis import ROOT, archive, profiles


def outcome(result):
    return dict(reason=result.reason, rate=result.rate, elapsed_s=result.elapsed, changes=result.changes)


def comparison(pairs):
    common = [(a['elapsed_s'], b['elapsed_s']) for a, b in pairs if a['rate'] and b['rate']]
    stats = dict(both_pass=len(common), seconds_saved=None,
                 first_only=sum(bool(a['rate']) and not b['rate'] for a, b in pairs),
                 second_only=sum(bool(b['rate']) and not a['rate'] for a, b in pairs),
                 both_fail=sum(not a['rate'] and not b['rate'] for a, b in pairs))
    if common:
        x, y = zip(*common)
        deltas = [a-b for a, b in common]
        stats.update(faster=sum(d < -1e-8 for d in deltas),
                     slower=sum(d > 1e-8 for d in deltas),
                     seconds_saved=sum(y)-sum(x),
                     first_total_s=sum(x), second_total_s=sum(y),
                     median_delta_s=median(deltas),
                     p95_delta_s=quantiles(deltas, n=20, method='inclusive')[-1] if len(common)>1 else None,
                     geometric_time_ratio=geometric_mean(a/b for a, b in common),
                     total_time_ratio=sum(x)/sum(y))
    return stats


def historical(templates):
    spans = {}
    for profile in templates:
        expected = Counter(r['id'] for r in archive(profile.folder, 16))
        spans[profile.name] = {}
        for row in json.loads((profile.folder/'results.json').read_text())['rows']:
            if row['arm'] != 'millwright' or not row['strictPass'] or row['oomKills']:
                continue
            width = row['workers']
            tests = archive(profile.folder, width)
            if row['peakActive'] != width or Counter(t['id'] for t in tests) != expected:
                raise ValueError('not a matched archive')
            seconds = (max(t['start']+t['duration'] for t in tests)-min(t['start'] for t in tests))/1000
            spans[profile.name][width] = dict(attempt_span_s=seconds, peak_bytes=row['peakBytes'],
                                             oom_kill=row['oomKills'], count=len(tests))
    return spans


def previous(templates):
    # Success durations in the original study are exactly recoverable from
    # rate and queue length. Its failed runs have no recoverable elapsed time.
    rows = []
    for name in ('outcomes', 'followup'):
        with gzip.open(ROOT/f'discovered/{name}.jsonl.gz', 'rt') as source:
            for line in source:
                row = json.loads(line)
                _, jobs, _ = scenario(templates, row['split'], row['seed'])
                policies = row['policies']
                for result in policies.values():
                    if result['rate'] and 'elapsed_s' not in result:
                        result['elapsed_s'] = 60*len(jobs)/result['rate']
                rows.append(policies)
    return {name: comparison([(r['full'], r[name]) for r in rows if name in r])
            for name in ('bounded', 'seed', 'keep', 'packed')}


def sweep(templates):
    widths = (16, 32, 64, 128)
    queues = []
    seed = 90000
    while len(queues) < 64:
        w, jobs, _ = scenario(templates, 'same', seed)
        seed += 1
        if len(jobs) >= max(widths):
            queues.append((w, jobs))
    report = []
    for cores in (2, 4):
        for contention in (0., .05):
            runs = []
            for world, jobs in queues:
                # Deliberately remove OOM and deadline effects in this sensitivity check.
                w = replace(world, cores=cores, contention=contention, timeout=3600.,
                            ram=(world.base+129*world.per_job)/.85)
                runs.append({n: outcome(run(w, jobs, n)) for n in widths})
            report.append(dict(cores=cores, contention=contention, queues=len(runs),
                               comparisons={f'{a}_vs_{b}': comparison([(r[a], r[b]) for r in runs])
                                            for a, b in ((16, 32), (32, 64), (32, 128), (64, 128))}))
    return report


if __name__ == '__main__':
    templates = profiles()
    report = dict(historical=historical(templates), full_vs=previous(templates), sweep=sweep(templates))
    (ROOT/'discovered/walltime.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')
