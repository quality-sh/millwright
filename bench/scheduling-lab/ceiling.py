"""Independent simulation seeds for the first-recommendation ceiling."""
import json
from hashlib import sha256

from decisions import SPLITS, scenario
from study import outcome, replay_policy, static, summarize
from synthesis import ROOT, profiles


def main():
    folder = ROOT/'direct'
    payload = (folder/'model.json').read_bytes()
    if sha256(payload).hexdigest() != 'a801f1cff46d10ad21514c91000f883766bf1120917363f23646eb0575cf0acc':
        raise ValueError('expected frozen experiment 04 model')
    model = json.loads(payload)
    templates = profiles()
    report = {}
    rows = []
    for i, split in enumerate(SPLITS):
        group = []
        for seed in range(50000+i*100, 50100+i*100):
            world, jobs, _ = scenario(templates, split, seed)
            held, _ = static(world, jobs)
            rates = {cap: result.rate for cap, result in held.items()}
            bounded = replay_policy(world, jobs, model, rates, ceiling=True)
            group.append(dict(student=bounded, refresh=replay_policy(world, jobs, model, rates),
                              once=outcome(held[bounded.get('first', world.initial)]),
                              keep=outcome(held[world.initial]),
                              best=outcome(max(held.values(), key=lambda r: r.rate))))
        report[split] = summarize(group)
        rows.extend(group)
    report['all'] = summarize(rows)
    (folder/'ceiling.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')


if __name__ == '__main__':
    main()
