"""Isolate the two branches, measurement bias and the effect of the seed."""
import gzip
import json
from collections import Counter
from dataclasses import replace
from statistics import fmean

from contest import PROGRAM_HASH, decode, interval, learned, load, score, summarize
from decisions import SPLITS, scenario
from discovery import Controller, OUT, seeds
from simulator import run
from study import static
from synthesis import ROOT, profiles
from walltime import outcome


def threshold_counts(start, cpu, stalls):
    counts = Counter()
    for end in range(start+1000, cpu[-1]['at']+1, 1000):
        u = [r['cpu_ratio'] for r in cpu if end-1000 < r['at'] <= end]
        p = [r for r in stalls if end-1000 < r['at'] <= end]
        if len(u) != 4 or len(p) != 4:
            counts['missing'] += 1
            continue
        busy = fmean(u) >= .85
        stall = fmean([r['stalls']['cpu_some'] for r in p],
                      weights=[r['interval_ms'] for r in p]) >= .6
        counts[('neither', 'cpu_only', 'stall_only', 'both')[busy+2*stall]] += 1
    return dict(counts)


def shadow():
    folder = ROOT/'data/52751886369'
    results = {}
    for cap in (32, 64, 128):
        name = folder/f'{cap}-D.json'
        original = json.loads(name.read_text())
        cpu = [r for r in map(json.loads, name.with_suffix('.json.aimd').read_text().splitlines())
               if r['cmd'] == 'sample']
        rows = list(map(json.loads, name.with_suffix('.json.shadow').read_text().splitlines()))
        stalls = [r for r in rows if 'cpu_some' in r.get('stalls', {})]
        cuts = [(a, b) for a, b in zip(cpu, cpu[1:]) if b['target_workers'] < a['target_workers']]
        results[cap] = dict(
            benchmark={k: original[k] for k in ('W', 'peakOverlap', 'memory_peak', 'oom_kill',
                                                'passed', 'tests_min', 'chromium', 'playwright')},
            dropped=rows[-1]['dropped'], cuts=len(cuts),
            cuts_while_draining=sum(b['active'] > a['target_workers'] for a, b in cuts),
            at_high_cpu=sum(b['cpu_ratio'] > .94 for _, b in cuts),
            thresholds=threshold_counts(rows[0]['at'], cpu, stalls))
    return results


def biased(p, bias):
    ctl = Controller(p)
    return lambda s: ctl(s._replace(stall=max(0., min(1., s.stall+bias))))


def main():
    frozen = load(OUT/'programs.json', PROGRAM_HASH)
    p, reduced = (decode(frozen[key]) for key in ('full', 'reduced'))
    templates = profiles()
    student = load(ROOT/'direct/model.json', 'a801f1cff46d10ad21514c91000f883766bf1120917363f23646eb0575cf0acc')
    variants = dict(full=p, cpu=replace(reduced, cooldown=p.cooldown),
                    no_age=replace(p, rules=p.rules[1:]), no_stall=replace(p, rules=p.rules[:1]),
                    seed=seeds(True)[2])
    groups = []
    with gzip.open(OUT/'followup.jsonl.gz', 'wt') as f:
        for index, group in enumerate(SPLITS):
            rows = []
            groups.append(rows)
            for seed in range(80000+100*index, 80100+100*index):
                w, jobs, _ = scenario(templates, group, seed)
                held, _ = static(w, jobs)
                best = max(r.rate for r in held.values())
                controls = {key: Controller(v) for key, v in variants.items()}
                controls.update(high=biased(p, .2), low=biased(p, -.2))
                results = {key: run(w, jobs, w.initial, control=c) for key, c in controls.items()}
                results['bounded'] = run(w, jobs, w.initial, policy=learned(student, 'bounded'))
                policies = {k: outcome(r) for k, r in results.items()}
                row = dict(seed=seed, split=group, best=best, policies=policies)
                print(json.dumps(row, allow_nan=False), file=f)
                rows.append(row)
    stats = summarize([r for rows in groups for r in rows])
    for key in stats:
        if key != 'full':
            diffs = [[score(r, 'full')-score(r, key) for r in g] for g in groups]
            stats[key]['full_minus_this_95'] = interval(diffs)
    report = dict(all=stats, shadow=shadow(),
                  groups={k: summarize(g) for k, g in zip(SPLITS, groups)})
    (OUT/'followup.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')


if __name__ == '__main__':
    main()
