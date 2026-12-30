"""Generate paired worker-limit counterfactuals and fit a small preference model."""
import argparse
import json
import math
from collections import Counter
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from random import Random
from statistics import fmean

from simulator import FEATURES, Job, World, run
from waves import dot

ROOT = Path(__file__).parent
ACTIONS = (.5, 1, 2, 4, 8)
GROUPS = ('same', 'quota', 'shock', 'tails')


@dataclass
class Profile:
    folder: Path
    name: str
    seconds: float
    memory8: float
    memory16: float
    world: World
    jobs: list


def archive(folder, width):
    data = json.loads((folder / f'steps-millwright-w{width}.json').read_text())
    tests = sorted(data['tests'], key=lambda t: t['start'])
    if len(tests) != 64 or any(t['status'] != 'passed' or t['retry'] for t in tests):
        raise ValueError(f'incomplete archive {folder} W={width}')
    return tests


def profiles():
    templates = []
    for app, run_id in [('grafana', 52183879126), ('miniflux', 52102576965)]:
        folder = ROOT / 'data/legacy' / f'oss-bench-{app}-default-virtual-{run_id}'
        meta = json.loads((folder / 'results.json').read_text())
        memory = {r['workers']: r['peakBytes'] / 2**20 for r in meta['rows']
                  if r['arm'] == 'millwright' and r['strictPass'] and not r['oomKills']}
        slope = (memory[16] - memory[8]) / 8
        world = World(4, 4, 8192, memory[8] - slope * 8, slope, 120)
        times = [t['duration']/1000 for t in archive(folder, 8)]
        # The split is an assumption, not an attribution of observed CPU.
        unscaled = [Job(.8*t, .08*t, .12*t) for t in times]
        rows = []
        run(world, unscaled, 8, trace=rows)
        scale = fmean(times) / fmean(r['end'] - r['start'] for r in rows)
        jobs = [Job(j.cpu*scale, j.delay*scale, j.service*scale) for j in unscaled]
        templates.append(Profile(folder, app, fmean(times), memory[8], memory[16], world, jobs))
    return templates


def diagnostic(profile):
    meta = json.loads((profile.folder / 'results.json').read_text())
    for row in meta['rows']:
        width = row['workers']
        actual = archive(profile.folder, width)
        result = run(profile.world, profile.jobs, width)
        span = (max(t['end'] for t in actual) - min(t['start'] for t in actual)) / 1000
        yield dict(profile=profile.name, width=width, measured_s=span, simulated_s=result.elapsed,
                   observed_mib=row['peakBytes']/2**20, predicted_mib=result.peak_mib,
                   span_error=result.elapsed / span - 1, reason=result.reason)


def draw(templates, group, seed):
    """Sample all exogenous work before any policy runs."""
    if group not in GROUPS:
        raise ValueError(group)
    rng = Random(seed)

    def log_uniform(low, high):
        return math.exp(rng.uniform(math.log(low), math.log(high)))

    cores = rng.choice((.5, 1.5, 3, 12, 24, 64) if group == 'quota' else (1, 2, 4, 8, 16))
    servers = rng.choice((1, 2, 4, 8, 16, 32))
    n = rng.choice((96, 160, 224))
    if group == 'tails':
        source = 'independent'
        center = log_uniform(.3, 4.)
        base, per_job = rng.uniform(180, 640), log_uniform(24, 256)
        sizes = [center * min(12., rng.paretovariate(1.5)) for _ in range(n)]
    else:
        profile = rng.choice(templates)
        source = profile.name
        base, per_job = profile.world.base, profile.world.per_job * log_uniform(.6, 1.8)
        sizes = [sum(vars(rng.choice(profile.jobs)).values()) for _ in range(n)]
    ram = rng.choice((2048, 4096, 8192, 16384, 32768))
    timeout = rng.choice((15, 30, 60, 90))
    world = World(cores, servers, ram, base, per_job, timeout)
    speed = log_uniform(.55, 1.8)
    cpu_fraction = rng.uniform(.08, .9)
    app_fraction = (1 - cpu_fraction) * rng.uniform(.1, .95)
    rtt = log_uniform(.005, .6)
    cold = rng.choice((0., 0., 1., 4.))
    scatter = rng.uniform(.04, .55)
    jobs = []
    for i, size in enumerate(sizes):
        size *= rng.lognormvariate(0, scatter)
        cpu = size * cpu_fraction / speed
        delay = size * (1 - cpu_fraction - app_fraction) + rtt * rng.lognormvariate(0, .4)
        service = size * app_fraction * rng.lognormvariate(0, .3)
        jobs.append(Job(cpu, delay + (cold if i < servers else 0.), service))
    if group == 'shock':
        lower_bound = max(sum(j.cpu for j in jobs)/cores, sum(j.service for j in jobs)/servers)
        world = replace(world, change_at=lower_bound*rng.uniform(.25, .75),
                        after_servers=servers*rng.choice((.125, .25, 4.)))
    return world, jobs, source


def episode(world, jobs, source):
    runs = [run(world, jobs, world.initial, multiplier=m) for m in ACTIONS]
    if any(r.features != runs[0].features for r in runs):
        raise AssertionError('counterfactuals did not share a pilot')
    adaptive = run(world, jobs, world.initial, adaptive=True)
    params = asdict(world)
    if not world.contention:
        del params['contention']
    if world.actual_memory == 1:
        del params['actual_memory']
    if math.isinf(world.change_at):
        params['change_at'] = None
    return dict(source=source, world=params, count=len(jobs), initial=world.initial,
                features=runs[0].features, targets=[r.target for r in runs],
                rates=[r.rate for r in runs], reasons=[r.reason for r in runs],
                aimd=adaptive.rate, aimd_reason=adaptive.reason)


def train(rows):
    # Solve (X'X + I) B = X'Y for all five outputs together. The positive
    # diagonal regularizer keeps the small normal matrix positive definite.
    n = len(FEATURES)
    matrix = [[float(i == j) for j in range(n + len(ACTIONS))] for i in range(n)]
    totals = [0.] * len(ACTIONS)
    for row in rows:
        best = max(row['rates'])
        if not best:
            continue
        x = row['features']
        y = [rate / best for rate in row['rates']]
        totals = [a+b for a, b in zip(totals, y)]
        xy = [*x, *y]
        for i, value in enumerate(x):
            matrix[i] = [a + value*b for a, b in zip(matrix[i], xy)]
    if not any(totals):
        raise ValueError('no valid training targets')
    for i, row in enumerate(matrix):
        pivot = [v / row[i] for v in row]
        for j, other in enumerate(matrix):
            if j != i:
                matrix[j] = [a - other[i]*b for a, b in zip(other, pivot)]
        matrix[i] = pivot
    weights = list(zip(*(r[n:] for r in matrix)))
    return dict(features=FEATURES, multipliers=ACTIONS, weights=weights,
                constant=totals.index(max(totals)))


def choose(model, x):
    if not x:
        return 1
    return max(range(len(ACTIONS)), key=lambda i: dot(model['weights'][i], x))


def pressure(x):
    if not x:
        return 1
    _, cpu, memory, deadline, *_ = x
    if deadline >= .75 or memory >= .78:
        return 0
    if cpu >= .86 or memory >= .65 or deadline >= .5:
        return 1
    return 2 if cpu >= .5 else 3


def score(model, rows):
    rates = {k: [] for k in ('keep', 'constant', 'pressure', 'learned', 'aimd', 'best_of_five')}
    choices = Counter()
    for row in rows:
        values, x = row['rates'], row['features']
        selected = choose(model, x)
        choices[str(ACTIONS[selected]) if x else 'no_pilot'] += 1
        rates['keep'].append(values[1])
        rates['constant'].append(values[model['constant']])
        rates['pressure'].append(values[pressure(x)])
        rates['learned'].append(values[selected])
        rates['aimd'].append(row['aimd'])
        rates['best_of_five'].append(max(values))
    best = rates['best_of_five']
    policies = {}
    for name, observed in rates.items():
        shares = [v / b for v, b in zip(observed, best) if b]
        policies[name] = dict(failures=observed.count(0), mean_share=fmean(shares) if shares else None)
    delta = [a-b for a, b in zip(rates['learned'], rates['constant'])]
    return dict(count=len(rows), recoverable=sum(b > 0 for b in best), policies=policies,
                learned_choices=choices, wins=sum(d > 0 for d in delta), ties=delta.count(0),
                losses=sum(d < 0 for d in delta))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=ROOT/'synthetic')
    parser.add_argument('--seed', type=int, default=731)
    parser.add_argument('--train', type=int, default=320)
    parser.add_argument('--test', type=int, default=80)
    args = parser.parse_args()
    if min(args.train, args.test) < 1:
        parser.error('positive scenario counts required')
    args.out.mkdir(parents=True, exist_ok=True)
    templates = profiles()
    report = dict(seed=args.seed, training_count=args.train,
                  calibration=[r for p in templates for r in diagnostic(p)], groups={})
    seed = args.seed
    with (args.out/'episodes.jsonl').open('w') as output:
        for group in ('train', *GROUPS):
            rows = []
            for _ in range(args.train if group == 'train' else args.test):
                row = episode(*draw(templates, 'same' if group == 'train' else group, seed))
                row.update(seed=seed, split=group)
                print(json.dumps(row, allow_nan=False), file=output)
                rows.append(row)
                seed += 1
            if group == 'train':
                model = train(rows)
                report['training_usable'] = sum(max(r['rates']) > 0 for r in rows)
                (args.out/'model.json').write_text(json.dumps(model, indent=2, allow_nan=False)+'\n')
            else:
                report['groups'][group] = score(model, rows)
    (args.out/'report.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')
    print(f"Saved {seed - args.seed} scenarios to {args.out}")


if __name__ == '__main__':
    main()
