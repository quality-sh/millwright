"""Experiment 10: locked paired evaluation and ablations."""
from collections import Counter
from dataclasses import replace
import gzip
import json
from statistics import fmean
from time import process_time

from contest import interval, load
from discovery import utility
from joint import BASE, GREEDY, OUT, Rule, execute, workload
from synthesis import profiles
from walltime import comparison, outcome

HASH = 'eb8e468999e4ea3489bbd267df44817dc9ef4cf6f0dd2f2b4422958a217c4edf'
GROUPS = ('clustered','shuffled','noisy','quota','shock','tails','server','combined')


def measure(case, winner):
    arms = dict(fifo=(BASE,True), greedy=(GREEDY,True), prior=(BASE,False), hand=(GREEDY,False),
                width=(replace(winner,mix=0,window=1,duration=0),False),
                rank=(replace(BASE,mix=winner.mix,window=winner.window,duration=winner.duration),True),
                joint=(winner,False))
    results = {}
    for name,(rule,fixed) in arms.items():
        events = []
        r = execute(case,rule,fixed,events)
        stats = outcome(r)
        if r.reason=='ok':
            assert sorted(e['id'] for e in events)==list(range(len(case[1])))
            stats['mean_attempt_s'] = fmean(e['end']-e['start'] for e in events)
        results[name] = stats
    best = max(results['fifo']['rate'],*(execute(case,replace(BASE,start=m),True).rate
                                          for m in (1,4,8)))
    for r in results.values():
        r['utility'] = utility(r['rate'],best)
    return results


def summarize(rows):
    report = {}
    for name in rows[0]['policies']:
        pairs = [(r['policies']['joint'],r['policies'][name]) for r in rows]
        stats = dict(reasons=Counter(b['reason'] for a,b in pairs),
                     changes=sum(b['changes'] for a,b in pairs),
                     utility=fmean(b['utility'] for a,b in pairs),joint_vs=comparison(pairs))
        common = [(a,b) for a,b in pairs if a['rate'] and b['rate']]
        if common:
            stats['joint_minus_mean_attempt_s'] = fmean(a['mean_attempt_s']-b['mean_attempt_s']
                                                        for a,b in common)
        report[name] = stats
    return report


def main():
    winner = Rule(**load(OUT/'winner.json',HASH))
    templates = profiles()
    rows = []
    start = process_time()
    with gzip.open(OUT/'outcomes.jsonl.gz','wt') as f:
        for index, group in enumerate(GROUPS):
            for seed in range(120000+50*index,120050+50*index):
                case = workload(templates,seed,group)
                row = dict(seed=seed,group=group,n=len(case[1]),policies=measure(case,winner))
                print(json.dumps(row,allow_nan=False),file=f)
                rows.append(row)
    elapsed = process_time()-start
    all_stats = summarize(rows)
    for name,stats in all_stats.items():
        if name!='joint':
            diffs = [[r['policies']['joint']['utility']-r['policies'][name]['utility']
                      for r in rows if r['group']==g] for g in GROUPS]
            stats['joint_minus_utility_95'] = interval(diffs)
    result = dict(digest=HASH,cpu_s=elapsed,all=all_stats,
                  groups={g:summarize([r for r in rows if r['group']==g]) for g in GROUPS})
    (OUT/'report.json').write_text(json.dumps(result,indent=2,allow_nan=False)+'\n')


if __name__=='__main__':
    main()
