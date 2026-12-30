"""Train and evaluate small worker-limit models, one simulation at a time."""
import argparse
import gzip
import json
from collections import Counter
from dataclasses import replace
from math import ceil
from pathlib import Path
from statistics import fmean

from decisions import SPLITS, candidates, scenario, training
from sensitivity import paired
from simulator import run
from student import advice, fit, predict
from synthesis import ACTIONS, ROOT, choose, profiles, train


def outcome(result):
    return dict(rate=result.rate, reason=result.reason)


def replay_policy(world, jobs, model, held, penalty=1, risk=True, ceiling=False):
    calls = []
    def control(view):
        cap, probability = advice(model, view, penalty)
        if ceiling and calls:
            cap = min(cap, calls[0][0])
        calls.append((cap, probability, cap != view.target))
        return cap
    result = run(world, jobs, world.initial, policy=control)
    row = outcome(result)
    row.update(decisions=len(calls), changes=sum(change for _, _, change in calls))
    if calls:
        first, probability, _ = calls[0]
        row['first'] = first
        if risk:
            row['hold_brier'] = (probability - int(held[first] == 0))**2
    return row


def static(world, jobs):
    """Hold every distinct cap after an identical first decision."""
    views = []
    def keep(view):
        if not views:
            views.append(view)
        return world.initial
    initial = run(world, jobs, world.initial, policy=keep)
    results = {world.initial: initial}
    if views:
        for m in ACTIONS:
            cap = min(world.limit, ceil(world.initial*m))
            if cap not in results:
                results[cap] = run(world, jobs, world.initial, multiplier=m)
    return results, views[0] if views else None


def evaluate(world, jobs, models, ridge):
    held, view = static(world, jobs)
    rates = {c: r.rate for c, r in held.items()}
    first = held[world.initial]
    best = max(held.values(), key=lambda r: r.rate)
    def fixed(index):
        cap = min(world.limit, ceil(world.initial*ACTIONS[index]))
        return outcome(held[cap] if view else first)
    row = dict(keep=outcome(first), double=fixed(2), best=outcome(best),
               aimd=outcome(run(world, jobs, world.initial, adaptive=True)),
               ridge=fixed(choose(ridge, first.features)))
    for name, model in models.items():
        row[name] = replay_policy(world, jobs, model, rates, risk=name != 'direct')
        if view and name != 'direct':
            errors = [(predict(model, x)[1] - int(not rates[c]))**2
                      for c, x in candidates(view).items()]
            row[name]['all_brier'] = fmean(errors)
    row['unpenalized'] = replay_policy(world, jobs, models['student'], rates, penalty=0)
    row['once'] = outcome(held[row['student'].get('first', world.initial)])
    return row, view, held


def summarize(rows):
    summary = {}
    for name in rows[0]:
        results = [r[name] for r in rows]
        shares = [r[name]['rate']/r['best']['rate'] for r in rows if r['best']['rate']]
        info = dict(failures=sum(not r['rate'] for r in results),
                    reasons=Counter(r['reason'] for r in results),
                    mean_share=fmean(shares) if shares else None)
        for key in ('hold_brier', 'all_brier'):
            values = [r[key] for r in results if key in r]
            info[key] = fmean(values) if values else None
        for key in ('decisions', 'changes'):
            info[key] = sum(r.get(key, 0) for r in results)
        info['vs_keep'] = paired([(r[name]['rate'], r['keep']['rate']) for r in rows])
        info['student_vs_this'] = paired([(r['student']['rate'], r[name]['rate']) for r in rows])
        summary[name] = info
    return summary


def twin(world, jobs, view, held):
    """Same observed pilot, then an unannounced eightfold drop in service capacity."""
    changed = replace(world, change_at=view.elapsed + .001, after_servers=world.servers/8)
    other, new_view = static(changed, jobs)
    if view != new_view:
        raise AssertionError('future change leaked into pilot')
    def near_best(rows):
        best = max(r.rate for r in rows.values())
        return {c for c, r in rows.items() if best and r.rate >= .95*best}
    a, b = near_best(held), near_best(other)
    return dict(any_label_changed=any(bool(held[c].rate) != bool(other[c].rate) for c in held),
                both_viable=bool(a and b), disjoint=bool(a and b and not a.intersection(b)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=ROOT/'direct')
    parser.add_argument('--cache', type=Path, help='directory of precomputed training sets')
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    templates = profiles()
    history = {}
    for flag in (True, False):
        if args.cache:
            with gzip.open(args.cache/f'study4-{flag}.jsonl.gz', 'rt') as f:
                rows = [json.loads(line) for line in f]
        else:
            rows = list(training(templates, flag))
        if len({r['seed'] for r in rows}) != len(rows) or not all(20000 <= r['seed'] < 21536 for r in rows):
            raise ValueError('invalid training split')
        history[flag] = rows
    full = history[True]
    quarter = [r for r in full if r['seed'] < 20384]
    models = dict(student=fit(full), linear=fit(full, hidden=0), direct=fit(full, two_heads=False),
                  original_shapes=fit(history[False]), quarter=fit(quarter),
                  linear_quarter=fit(quarter, hidden=0))
    ridge = train([r for r in full if not r['at']])
    (args.out/'model.json').write_text(json.dumps(models['student'], indent=2, allow_nan=False)+'\n')
    report = dict(training={}, groups={}, twins=Counter())
    for flag, rows in history.items():
        report['training']['augmented' if flag else 'original'] = dict(
            decisions=len(rows), later=sum(r['at'] > 0 for r in rows),
            labels=sum(len(r['labels']) for r in rows), shapes=Counter(r['shape'] for r in rows),
            failed_caps=sum(t['failure'] for r in rows for t in r['labels']))
    all_rows = []
    with gzip.open(args.out/'outcomes.jsonl.gz', 'wt') as output:
        for i, split in enumerate(SPLITS):
            group = []
            for seed in range(40000+i*100, 40100+i*100):
                world, jobs, shape = scenario(templates, split, seed)
                row, view, held = evaluate(world, jobs, models, ridge)
                if split == 'same' and view:
                    report['twins']['pairs'] += 1
                    report['twins'].update(twin(world, jobs, view, held))
                print(json.dumps(dict(seed=seed, split=split, shape=shape, policies=row),
                                 allow_nan=False), file=output)
                group.append(row)
            all_rows.extend(group)
            report['groups'][split] = summarize(group)
    report['all'] = summarize(all_rows)
    (args.out/'report.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')


if __name__ == '__main__':
    main()
