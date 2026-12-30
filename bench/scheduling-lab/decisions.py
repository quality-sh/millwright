"""Counterfactual supervision from identical observable prefixes."""
import json
from dataclasses import replace
from functools import lru_cache
from math import ceil, log2
from random import Random

from simulator import Job, run
from synthesis import ACTIONS, ROOT, draw

FEATURES = ('cpu', 'memory', 'p95_deadline', 'remote_share', 'tail_spread', 'log_headroom',
            'log_remaining', 'log_cores', 'log_target', 'oldest_deadline', 'fraction_done',
            'log_candidate', 'log_change')
SPLITS = ('same', 'quota', 'shock', 'tails', 'panels', 'combined')


def candidates(view):
    caps = {min(view.limit, ceil(view.initial * m)) for m in ACTIONS}
    return {c: (*view.signals, log2(c/view.initial), log2(c/view.target)) for c in sorted(caps)}


def collect(world, jobs, at, behavior):
    """Replay from time zero so active work and remaining deadlines survive the fork."""
    origin = None
    results = {}
    for cap in sorted({min(world.limit, ceil(world.initial*m)) for m in ACTIONS}):
        index = 0
        def policy(view):
            nonlocal index, origin
            if index == at:
                if origin is not None and origin != view:
                    raise AssertionError('divergent pilot')
                origin = view
            index += 1
            return behavior if index <= at else cap
        results[cap] = run(world, jobs, world.initial, policy=policy)
        if index <= at:
            return None
    times = {c: r.elapsed-origin.elapsed for c, r in results.items() if r.reason == 'ok'}
    labels = [dict(cap=c, features=x, failure=int(c not in times),
                   speed=min(times.values())/times[c] if c in times else None,
                   weight=1/len(results)) for c, x in candidates(origin).items()]
    return dict(done=origin.done, labels=labels, features=results[world.initial].features,
                rates=[results[min(world.limit, ceil(world.initial*m))].rate for m in ACTIONS])


@lru_cache
def durations(name):
    group = json.loads((ROOT/'data/shapes.json').read_text())[name]
    values = group['duration_ms']
    if len(values) != group['outcomes']['passed'] or min(values) <= 0:
        raise ValueError('incomplete shape')
    return values


def scenario(templates, split, seed, augment=True, force=None):
    rng = Random(f'world-{seed}')
    group = split
    if split == 'train':
        group = rng.choice(('same', 'same', 'shock'))
    if split in ('panels', 'combined'):
        group = 'same'
    world, jobs, source = draw(templates, group, seed)
    if split == 'train':
        world = replace(world, contention=rng.uniform(0, .06), actual_memory=rng.uniform(.9, 1.25))
    if split == 'combined':
        world = replace(world, contention=.05, actual_memory=1.25)
    if split == 'panels':
        force = 'panels'
    if split == 'train' and force == 'panels':
        raise ValueError('reserved distribution')
    if augment and split == 'train' and not force:
        force = rng.choice((None, None, 'categories', 'dashboards', 'datasource'))
    if not force:
        return world, jobs, source
    samples = rng.choices(durations(force), k=len(jobs))
    sizes = [j.cpu+j.delay+j.service for j in jobs]
    # Rescale to preserve total work; observed wall times are not CPU service times.
    scale = sum(sizes) / sum(s*t for s, t in zip(sizes, samples))
    varied = [Job(j.cpu*t*scale, j.delay*t*scale, j.service*t*scale) for j, t in zip(jobs, samples)]
    return world, varied, force


def training(templates, augment, start=20000, count=1536):
    for seed in range(start, start+count):
        world, jobs, source = scenario(templates, 'train', seed, augment)
        rng = Random(f'prefix-{seed}')
        width = world.initial
        windows = (len(jobs)-width-1) // max(8, width)
        at = rng.randint(1, windows) if windows > 0 and rng.random() < .5 else 0
        behavior = ceil(width * rng.choice((.5, 1, 1, 2, 4)))
        row = collect(world, jobs, at, behavior)
        if row:
            yield dict(**row, at=at, seed=seed, shape=source)
