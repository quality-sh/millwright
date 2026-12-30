"""Cross-file source prediction and a tiny exhaustive scheduling reference."""
import json
import sys
from collections import Counter
from itertools import permutations
from pathlib import Path
from statistics import fmean, median
from time import process_time

import numpy as np
from scipy.stats import spearmanr

from simulator import Job, World, run

ROOT = Path(__file__).resolve().parent


def dispatch(runs):
    names = ('fifo','shuffle','source','longest','greedy','planned')
    expected = {(w,n,r) for w in (2,3) for n in names for r in range(6)}
    for run in runs:
        expected.remove((run['width'],run['name'],run['round']))
        if (sorted(run['order']) != list(range(6)) or
                sorted(r['i'] for r in run['results']) != list(range(6))):
            raise ValueError('incomplete or repeated probe work')
    if expected:
        raise ValueError('incomplete round')
    return {w:summarize({n:[r for r in runs if r['name']==n and r['width']==w]
                         for n in names}) for w in (2,3)}


def oracle(world, jobs, max_width):
    """Only for small, mutually independent groups. Non-idling, fixed width."""
    if len(jobs) > 7:
        raise ValueError('offline enumeration limited to seven groups')
    evaluated = 0
    by_width = {}
    for width in range(1, min(max_width, world.limit, len(jobs))+1):
        results = []
        for order in permutations(range(len(jobs))):
            result = run(world, [jobs[i] for i in order], width)
            evaluated += 1
            if result.reason == 'ok':
                results.append((result.elapsed, order))
        if results:
            elapsed, order = min(results)
            by_width[width] = dict(elapsed=elapsed, order=order, success=len(results),
                                   mean=fmean(t for t, _ in results))
    if not by_width:
        return dict(evaluated=evaluated, by_width={}, elapsed=None, fifo=None)
    best = min(by_width, key=lambda w: by_width[w]['elapsed'])
    fixed = [run(world, jobs, w) for w in by_width]
    return dict(evaluated=evaluated, by_width=by_width, width=best,
                elapsed=by_width[best]['elapsed'],
                fifo=min((r.elapsed for r in fixed if r.reason == 'ok'), default=None))


def fold_predictions(rows):
    """Hold out one spec file. No features means the training median."""
    files = np.array([f for f, _, _ in rows])
    x = np.log1p([counts for _, counts, _ in rows])
    y = np.array([seconds for _, _, seconds in rows])
    out = np.empty(len(y))
    for file in np.unique(files):
        train = files != file
        if x.shape[1] == 0:
            out[~train] = np.median(y[train])
            continue
        scale = x[train].std(axis=0)
        z = (x-x[train].mean(axis=0))/np.where(scale > 1e-8, scale, 1)
        target = np.log(y[train])
        penalty = np.eye(x.shape[1])*len(target)/4
        weights = np.linalg.solve(z[train].T @ z[train]+penalty,
                                  z[train].T @ (target-target.mean()))
        out[~train] = np.exp(target.mean()+z[~train] @ weights)
    return out.tolist()


def grafana():
    folder = ROOT/'data/52730930378'
    features = json.loads((folder/'static.json').read_text())
    index = {r['file']+':'+r['title']: r for r in features}
    with (folder/'16-stock.json.events').open() as f:
        events = map(json.loads, f)
        catalog = next(events)['catalog']
        assert sorted(catalog) == sorted(index) and len(features) == len(index)
        attempts = {}
        for event in events:
            if 'verdict' in event:
                continue
            attempts.setdefault(event['attemptKey'], {}).update(event)
    assert sorted(e['title'] for e in attempts.values()) == sorted(catalog)
    report = dict(outcomes=Counter(e['status'] for e in attempts.values()),
                  files=len({r['file'] for r in features}),
                  navigation={k:sum(bool(r[k]['navigation']) for r in features)
                              for k in ('body','graph')})
    for label in ('duration','body'):
        rows = [(index[e['title']], (e['duration'] if label == 'duration' else
                                      e['bodyEnd']-e['bodyStart'])/1000)
                for e in attempts.values() if e['status']=='passed']
        actual = [t for _, t in rows]
        results = dict(n=len(rows), files=len({r['file'] for r, _ in rows}))
        for model in ('median','body','graph'):
            pred = fold_predictions([(r['file'], [] if model=='median' else list(r[model].values()), t)
                                     for r, t in rows])
            results[model] = dict(mae_s=fmean(abs(t-p) for t,p in zip(actual,pred)))
            if model != 'median':
                results[model]['spearman'] = float(spearmanr(actual,pred).statistic)
        report[label] = results
    return report


def summarize(arms):
    summary = {}
    for name, trials in arms.items():
        assert [t['round'] for t in trials] == list(range(6))
        summary[name] = {k:median(t[k] for t in trials)
                         for k in ('elapsed_ms','including_context_ms')}
        summary[name]['mean_body_ms'] = fmean(r['body_ms'] for t in trials for r in t['results'])
        if 'decision_ms' in trials[0]:
            summary[name]['median_dispatch_ms'] = median(t['decision_ms'] for t in trials)
        if 'planned' in arms:
            summary[name]['faster_than_plan'] = sum(t['elapsed_ms'] < p['elapsed_ms']
                                                    for t,p in zip(trials,arms['planned']))
        for key in ('elapsed_ms','including_context_ms'):
            deltas = [f[key]-t[key] for f,t in zip(arms['fifo'],trials)]
            summary[name][key+'_vs_fifo'] = dict(wins=sum(d>0 for d in deltas),
                                                saved=sum(deltas), median_saved=median(deltas))
    return summary


def probe(data):
    arms = {}
    for trial in data['runs']:
        arms.setdefault(trial['name'], []).append(trial)
    observations = []
    jobs = []
    for i, source in enumerate(data['source']):
        def records(name):
            return [next(r for r in t['results'] if r['i']==i) for t in arms[name]]
        serial = median(r['body_ms'] for r in records('serial'))
        timed = records('cdp')
        metrics = {k:median(r['metrics'][k] for r in timed) for k in timed[0].get('metrics',{})}
        observations.append(dict(title=source['title'], serial_ms=serial, metrics_ms=metrics,
                                 cdp_extra_ms=median(r['slot_ms']-r['body_ms'] for r in timed),
                                 by_arm_ms={a:median(r['body_ms'] for r in records(a)) for a in arms}))
        # Optimistic decomposition, not a fitted contention model. Force
        # strictly positive service and local stages in the existing simulator.
        total = serial/1000
        cpu = min(total-1e-6, max(1e-6, metrics.get('TaskDuration',0)/1000))
        jobs.append(Job(cpu, max(0.,total-cpu-1e-6), 1e-6))
    world = World(1, 3, 1024, 100, 100, 10)
    start = process_time()
    reference = oracle(world, jobs, 3)
    reference['cpu_s'] = process_time()-start
    reference['arms_s'] = {name:fmean(run(world,[jobs[i] for i in t['order']],t['width']).elapsed
                                      for t in trials) for name,trials in arms.items()}
    return dict(arms=summarize(arms), per_test=observations, oracle_s=reference)


if __name__ == '__main__':
    if sys.argv[1:] == ['--dispatch']:
        report = dispatch(json.loads((ROOT/'data/dispatch.json').read_text())['runs'])
        target = ROOT/'dispatch.json'
    else:
        report = dict(grafana=grafana(), probe=probe(json.loads((ROOT/'data/mix.json').read_text())))
        target = ROOT/'envelope.json'
    target.write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')
