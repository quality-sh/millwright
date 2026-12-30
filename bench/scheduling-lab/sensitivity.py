"""Stress the frozen worker-limit preference without changing its training set."""
import json
from collections import Counter
from dataclasses import replace
from hashlib import sha256
from statistics import geometric_mean

from synthesis import GROUPS, ROOT, choose, draw, episode, profiles, score


def paired(pairs):
    ratios = [a/b for a, b in pairs if a and b]
    return dict(both_pass=len(ratios), both_fail=sum(not a and not b for a, b in pairs),
                learned_only=sum(a > 0 and not b for a, b in pairs),
                baseline_only=sum(b > 0 and not a for a, b in pairs),
                throughput_ratio=geometric_mean(ratios) if ratios else None)


def compare(model, rows):
    indices = [choose(model, r['features']) for r in rows]
    report = score(model, rows)
    report['learned_outcomes'] = Counter(r['reasons'][i] for r, i in zip(rows, indices))
    for name, index in [('keep', 1), ('constant', model['constant'])]:
        report['vs_' + name] = paired([(r['rates'][i], r['rates'][index])
                                      for r, i in zip(rows, indices)])
    return report


def main():
    folder = ROOT/'synthetic'
    payload = (folder/'model.json').read_bytes()
    if sha256(payload).hexdigest() != 'ee98202463e151fdd38c8f616aa74d83fa5fae880147746784e4c3450bd2d371':
        raise ValueError('expected frozen experiment 03 model')
    model = json.loads(payload)
    templates = profiles()
    evaluation = [json.loads(s) for s in (folder/'episodes.jsonl').read_text().splitlines()]
    evaluation = [r for r in evaluation if r['split'] != 'train']
    if len({r['seed'] for r in evaluation}) != 320 or len(evaluation) != 320:
        raise ValueError('expected 320 distinct evaluation seeds')
    report = {}
    for name, stress in [('original', {}), ('contention', dict(contention=.05)),
                         ('memory', dict(actual_memory=1.25)),
                         ('combined', dict(contention=.05, actual_memory=1.25))]:
        rows = []
        for ref in evaluation:
            world, jobs, source = draw(templates, ref['split'], ref['seed'])
            row = episode(replace(world, **stress), jobs, source)
            row.update(split=ref['split'], seed=ref['seed'])
            if not stress and json.loads(json.dumps(row)) != ref:
                raise ValueError(f"changed baseline at seed {ref['seed']}")
            rows.append(row)
        report[name] = {g: compare(model, [r for r in rows if r['split'] == g]) for g in GROUPS}
        report[name]['paired_all'] = compare(model, rows)
    (folder/'sensitivity.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')


if __name__ == '__main__':
    main()
