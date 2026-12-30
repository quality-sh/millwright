"""Locked comparison of selected controllers. Standard library only."""
import gzip
import json
from collections import Counter
from dataclasses import asdict
from hashlib import sha256
from random import Random
from statistics import fmean, median
from time import process_time_ns

from decisions import scenario, SPLITS
from discovery import Controller, OUT, Program, seeds, utility
from sensitivity import paired
from simulator import Aimd, run
from student import advice
from study import static
from synthesis import ROOT, profiles
from walltime import outcome

PROGRAM_HASH = '29bc793009ee07b3ff551c017541e22357f8122c966ed625f59781d15189740a'


def decode(data):
    return Program(tuple(map(tuple, data['rules'])), data['default'], data['cooldown'])


def load(path, digest):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError(f'expected frozen {path}')
    return json.loads(raw)


def interval(groups):
    rng = Random(957)
    samples = sorted(fmean(x for group in groups for x in rng.choices(group, k=len(group)))
                     for _ in range(2000))
    return [samples[49], samples[1949]]


def score(row, name):
    return utility(row['policies'][name]['rate'], row['best'])


def summarize(rows):
    summary = {}
    for name in rows[0]['policies']:
        entries = [r['policies'][name] for r in rows]
        summary[name] = dict(
            utility=fmean(score(r, name) for r in rows),
            reasons=Counter(e['reason'] for e in entries),
            changes=sum(e['changes'] for e in entries),
            vs_full=paired([(r['policies']['full']['rate'], e['rate']) for r, e in zip(rows, entries)]))
    return summary


def learned(model, mode):
    first = None
    def choose(v):
        nonlocal first
        if first is not None and mode == 'once':
            return first
        cap, _ = advice(model, v)
        if first is None:
            first = cap
        return min(cap, first) if mode == 'bounded' else cap
    return choose


def compete(w, jobs, programs, student, linear):
    held, _ = static(w, jobs)
    policies = {}
    def record(name, **kwargs):
        result = run(w, jobs, w.initial, **kwargs)
        policies[name] = outcome(result)
    record('keep')
    record('double', multiplier=2)
    record('aimd', adaptive=True)
    record('packed', adaptive=Aimd(packed=True))
    record('drain', adaptive=Aimd(packed=True, drain=True))
    for mode in ('linear', 'neural', 'once', 'bounded'):
        record(mode, policy=learned(linear if mode == 'linear' else student, mode))
    for name, p in programs.items():
        record(name, control=Controller(p))
    record('stale', control=Controller(programs['full'], lag=2))
    return dict(best=max(r.rate for r in held.values()), policies=policies)


def timing(templates, program):
    # Force the same admission decisions so elapsed CPU times cover identical jobs.
    batch = [scenario(templates, 'train', i)[:2] for i in range(60200, 60216)]
    costs = []
    for trial in range(7):
        elapsed = {}
        ticks = 0
        def observe(s):
            nonlocal ticks
            ctl(s)
            ticks += 1
            return s.target
        for instrumented in ((False, True) if trial % 2 else (True, False)):
            start = process_time_ns()
            for w, jobs in batch:
                ctl = Controller(program)
                run(w, jobs, w.initial, control=observe if instrumented else None)
            elapsed[instrumented] = process_time_ns()-start
        costs.append((elapsed[True]-elapsed[False])/1000)
    return dict(paired_trials=len(costs), suites=len(batch), ticks=ticks,
                incremental_us_per_tick=median(costs)/ticks,
                incremental_us_per_suite=median(costs)/len(batch))


def main():
    frozen = load(OUT/'programs.json', PROGRAM_HASH)
    programs = {k: decode(p) for k, p in frozen.items()}
    original = json.loads((OUT/'full.json').read_text())[:len(seeds(True))]
    programs['seed'] = decode(max(original, key=lambda item: item['train'])['program'])
    linear = load(OUT/'linear.json', '0c9249f9ac91931a1291fcfaba05eecccfcf928df6a80521fb72bc9d8ebe3613')
    student = load(ROOT/'direct/model.json', 'a801f1cff46d10ad21514c91000f883766bf1120917363f23646eb0575cf0acc')
    templates = profiles()
    groups = {}
    start = process_time_ns()
    with gzip.open(OUT/'outcomes.jsonl.gz', 'wt') as f:
        for index, group in enumerate(SPLITS):
            rows = groups[group] = []
            for seed in range(70000+100*index, 70100+100*index):
                world, jobs, shape = scenario(templates, group, seed)
                row = compete(world, jobs, programs, student, linear)
                row.update(seed=seed, split=group, shape=shape)
                print(json.dumps(row, allow_nan=False), file=f)
                rows.append(row)
    cpu_s = (process_time_ns()-start)/1e9
    all_rows = [r for group in groups.values() for r in group]
    stats = summarize(all_rows)
    for name in ('packed', 'drain', 'bounded', 'reduced', 'seed', 'stale'):
        diffs = [[score(r, 'full')-score(r, name) for r in group] for group in groups.values()]
        stats[name]['full_minus_this_95'] = interval(diffs)
    report = dict(program_hash=PROGRAM_HASH, seed_program=asdict(programs['seed']),
                  comparison_cpu_s=cpu_s, cost=timing(templates, programs['full']),
                  groups={name: summarize(rows) for name, rows in groups.items()}, all=stats)
    (OUT/'report.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')


if __name__ == '__main__':
    main()
