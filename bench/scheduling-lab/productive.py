"""Experiment 12: train width on completion rate, cost and resource feedback."""
from dataclasses import asdict, dataclass, replace
from hashlib import sha256
import json
from math import ceil, log2
from random import Random
from statistics import fmean

from joint import BASE, Dispatcher, Hint, Rule as Ranking, workload
from simulator import Aimd, Job, World, run
from synthesis import ROOT, profiles
from walltime import comparison, outcome

OUT = ROOT/'productive'
JOINT = Ranking(**json.loads((ROOT/'joint/winner.json').read_text()))


@dataclass(frozen=True)
class Rule:
    start: float = 2
    seconds: int = 3
    wave: float = .5
    busy: float = .85
    gain: float = .05
    slowdown: float = .2
    step: float = .25
    age: float = .35


class Feedback:
    def __init__(self, rule, compare=True):
        self.rule, self.compare = rule, compare
        self.last = self.start = self.count = self.total = self.busy = 0
        self.previous = None

    def step(self, s, total):
        """total is the cumulative duration of finished attempts, in seconds."""
        n, r = s.target, self.rule
        self.busy += (s.now-self.last)*s.cpu
        self.last = s.now
        elapsed, count = s.now-self.start, s.done-self.count
        if s.memory >= .78 or (s.active <= n and elapsed >= 2 and s.age >= r.age):
            self.previous = None
            target = max(1, n//2)
        elif s.active > n or elapsed < r.seconds or count < n*r.wave:
            return n
        else:
            rate, cost = count/elapsed, (total-self.total)/count
            prev = self.previous
            if (self.compare and prev and n > prev[0] and rate <= prev[1]*(1+r.gain)
                    and cost >= prev[2]*(1+r.slowdown)):
                target = prev[0]
            elif self.busy/elapsed >= r.busy or s.memory >= .7:
                target = n
            else:
                target = min(s.limit, n+ceil(n*r.step))
            self.previous = n, rate, cost
        self.start, self.count, self.total, self.busy = s.now, s.done, total, 0
        return target


class Meter(Dispatcher):
    total = 0.

    def complete(self, i, elapsed):
        super().complete(i, elapsed)
        self.total += elapsed


def measure(case, rule=None, *, arm='trained', compare=True, fixed=None):
    w, jobs, hints = case
    meter = Meter(BASE if arm == 'aimd' else JOINT, hints, w.cores)
    width, control, adaptive = w.initial, None, False
    if fixed is not None:
        width = min(w.limit, ceil(fixed*w.cores))
    elif arm == 'aimd':
        adaptive = Aimd(packed=True, drain=True)
    elif arm == 'joint':
        control = JOINT.controller()
    else:
        width = min(w.limit, ceil(rule.start*w.cores))
        feedback = Feedback(rule, compare)
        def control(s):
            return feedback.step(s, meter.total)
    result = run(w, jobs, width, control=control, adaptive=adaptive, dispatch=meter)
    return dict(**outcome(result), mean_s=meter.total/len(jobs) if result.rate else None)


def reward(row, reference):
    if not row['rate']:
        return 0.
    if not reference:
        return 2.
    wall, mean = reference
    return 1 + .9*min(1.2, wall/row['elapsed_s']) + .1*min(1.2, mean/row['mean_s'])


def packed(seed):
    # Aggregate development measurements from 52875258163, D vs J.
    rng = Random(seed)
    cpu = 374.484385 / 129
    penalty = (404.299948/374.484385-1) / log2(15.376336/8)
    per_slot = (6697996288-4917344939) / (22+2/3-10) / 2**20
    base = 4917344939/2**20 - 10*per_slot
    cores = rng.choice((2, 4, 4, 8))
    w = World(cores, rng.choice((2, 4, 8)), 8192, base, per_slot, rng.choice((30, 90)),
              contention=penalty*rng.uniform(.5, 2), actual_memory=rng.uniform(.8, 1.25))
    scale = rng.uniform(.6, 1.4)
    wait = rng.uniform(.35, 2.5)
    jobs = [Job(cpu*scale*rng.lognormvariate(-.03, .24), wait*rng.uniform(.5, 1.5),
                rng.uniform(.05, .4)) for _ in range(129)]
    return w, jobs, [Hint(i%3, True) for i in range(len(jobs))]


def case_for(templates, seed, group):
    if group == 'packed':
        return packed(seed)
    w, jobs, hints = workload(templates, seed, group)
    if group == 'network':
        jobs = [Job(j.cpu*.1, j.delay+1, j.service*.2) for j in jobs]
        hints = [h._replace(cpu=False) for h in hints]
    return w, jobs, hints


def batch(templates, start, count):
    groups = ('train', 'packed', 'network', 'train', 'shock', 'packed', 'server', 'train')
    for i in range(count):
        case = case_for(templates, start+i, groups[i%len(groups)])
        fixed = [measure(case, fixed=m) for m in (1, 1.5, 2, 3, 4, 8)]
        reference = min(((r['elapsed_s'], r['mean_s']) for r in fixed if r['rate']), default=None)
        yield case, reference


DOMAIN = dict(start=(1, 1.5, 2, 2.5, 3), seconds=(2, 3, 4, 6), wave=(.25, .5, 1),
              busy=(.65, .75, .8, .85, .9, .95), gain=(0, .05, .1, .2),
              slowdown=(.05, .1, .2, .3), step=(.125, .25, .5, 1), age=(.2, .3, .35, .45))


def train():
    templates = profiles()
    training = list(batch(templates, 131000, 80))
    validation = list(batch(templates, 132000, 128))
    rng = Random(1212)
    scores = {}
    elite = [Rule()]
    for i in range(96):
        candidate = Rule()
        while candidate in scores:
            keys = rng.sample(list(DOMAIN), rng.choice((1, 2, 3, len(DOMAIN))))
            candidate = replace(rng.choice(elite), **{k:rng.choice(DOMAIN[k]) for k in keys})
        scores[candidate] = fmean(reward(measure(c, candidate), ref) for c, ref in training)
        elite = sorted(scores, key=scores.get, reverse=True)[:12]
    finalists = {r:fmean(reward(measure(c, r), ref) for c, ref in validation) for r in elite}
    winner = max(finalists, key=finalists.get)
    OUT.mkdir(exist_ok=True)
    records = [dict(rule=asdict(r), train=v, validation=finalists.get(r)) for r, v in scores.items()]
    (OUT/'search.json').write_text(json.dumps(records, indent=2)+'\n')
    raw = (json.dumps(asdict(winner), indent=2)+'\n').encode()
    (OUT/'winner.json').write_bytes(raw)
    print(winner, finalists[winner], sha256(raw).hexdigest())


def evaluate(digest):
    raw = (OUT/'winner.json').read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError('wrong frozen rule')
    rule = Rule(**json.loads(raw))
    templates = profiles()
    groups = ('packed', 'quota', 'tails', 'combined', 'clustered', 'shock', 'network', 'server')
    rows = []
    for i in range(400):
        group = groups[i%len(groups)]
        seed = 133000+i
        case = case_for(templates, seed, group)
        rows.append(dict(group=group, seed=seed, trained=measure(case, rule),
                         no_rollback=measure(case, rule, compare=False),
                         joint=measure(case, arm='joint'), aimd=measure(case, arm='aimd')))
    def summarize(batch):
        summary = {}
        for arm in ('joint', 'aimd', 'no_rollback'):
            pairs = [(r['trained'], r[arm]) for r in batch]
            stats = comparison(pairs)
            common = [(a['mean_s'], b['mean_s']) for a,b in pairs if a['rate'] and b['rate']]
            if common:
                stats['mean_attempt_ratio'] = sum(a for a,b in common)/sum(b for a,b in common)
            summary[arm] = stats
        return summary
    report = dict(sha256=digest, all=summarize(rows),
                  groups={g:summarize([r for r in rows if r['group']==g]) for g in groups})
    (OUT/'report.json').write_text(json.dumps(report, indent=2, allow_nan=False)+'\n')
    print(json.dumps(report['all'], indent=2))


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--train', action='store_true')
    action.add_argument('--evaluate', metavar='SHA256')
    args = parser.parse_args()
    if args.train:
        train()
    else:
        evaluate(args.evaluate)
