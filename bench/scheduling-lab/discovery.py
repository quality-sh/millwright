"""Experiment 05. Search a bounded decision-list language by whole-suite replay."""
import json
from collections import deque
from dataclasses import asdict, dataclass, replace
from hashlib import sha256
from random import Random
from statistics import fmean

from decisions import scenario
from simulator import run
from study import static
from synthesis import ROOT, profiles

OUT = ROOT/'discovered'
BASE = dict(cpu=(.4, .6, .75, .85, .92, .98),
            memory=(.25, .4, .5, .6, .7, .75),
            age=(.08, .15, .25, .35, .5, .7, .85),
            width=(.5, .75, 1., 1.5, 2., 3., 4.),
            progress=(.05, .25, .5, .75, .9),
            waves=(.5, 1., 2., 4., 8.))
EXTRA = dict(stall=(.05, .2, .4, .6, .8, .95),
             remote=(.1, .25, .5, .7, .9),
             request_age=(.05, .1, .2, .4, .6),
             marginal=(-.1, -.02, 0., .02, .1))
MOVES = ('halve', 'cut', 'hold', 'add', 'grow', 'double')
COOLDOWNS = (1, 2, 3, 5, 8)


@dataclass(frozen=True)
class Program:
    rules: tuple
    default: str
    cooldown: int

    def decide(self, values):
        for key, above, threshold, action in self.rules:
            x = values[key]
            if x is not None and (x >= threshold) == above:
                return action
        return self.default


def sensors(history):
    s = history[-1]
    marginal = None
    if s.now - history[0].now >= 10:
        a = history[0]
        b = next(x for x in history if x.now == s.now - 5)
        before = (b.occupied_seconds-a.occupied_seconds)/5
        after = (s.occupied_seconds-b.occupied_seconds)/5
        if min(before, after) > 0 and abs(after-before) >= .5:
            marginal = (s.done - 2*b.done + a.done)/(5*(after-before))
    return dict(cpu=s.cpu, memory=s.memory, age=s.age, width=s.target/s.initial,
                progress=s.done/(s.done+s.queued+s.active), waves=s.queued/s.initial,
                stall=s.stall, remote=s.waiting/max(1, s.active),
                request_age=s.request_age, marginal=marginal)


class Controller:
    def __init__(self, program, lag=0):
        self.program = program
        self.lag = lag
        self.history = deque(maxlen=11)
        self.delay = deque()
        self.next_change = self.last_growth = 0

    def __call__(self, s):
        self.history.append(s)
        self.delay.append(sensors(self.history))
        values = self.delay.popleft() if len(self.delay) > self.lag else None
        n = s.target
        if s.memory >= .78:
            target = max(1, n//2)
        elif s.active > n or s.now < self.next_change or values is None:
            return n
        else:
            action = self.program.decide(values)
            target = dict(halve=n//2, cut=3*n//4, hold=n, add=n+1,
                          grow=(3*n+1)//2, double=2*n)[action]
            target = max(1, min(s.limit, target))
        if target > n:
            if s.done <= self.last_growth:
                return n
            self.last_growth = s.done
        if target != n:
            self.next_change = s.now + self.program.cooldown
        return target


def utility(rate, best):
    if not rate:
        return 0.
    return 1 + (min(1.2, rate/best) if best else 1.)


def seeds(full):
    risk = ('age', True, .4, 'halve')
    hold = ('memory', True, .5, 'hold')
    hot = ('cpu', True, .92, 'hold')
    slow = ('stall', True, .4, 'hold') if full else ('cpu', True, .85, 'hold')
    backlog = ('request_age', True, .2, 'cut') if full else ('age', True, .25, 'cut')
    return [Program((), 'hold', 1), Program((risk, hold, hot), 'grow', 3),
            Program((risk, hold, slow), 'add', 2),
            Program((risk, hold, backlog, slow), 'double', 5),
            Program((risk, hold, ('width', True, 2., 'hold')), 'grow', 1),
            Program((risk, hot, hold), 'double', 8)]


def evolve(rng, full, score):
    domain = {**BASE, **EXTRA} if full else BASE
    pick = rng.choice

    def rule():
        key = pick(tuple(domain))
        return key, pick((True, False)), pick(domain[key]), pick(MOVES)

    def random_program():
        return Program(tuple(rule() for _ in range(rng.randint(1, 5))),
                       pick(MOVES[2:]), pick(COOLDOWNS))

    def mutate(parent, other):
        rules = list(parent.rules)
        i = rng.randrange(len(rules)) if rules else 0
        mode = rng.randrange(10)
        if mode == 0:
            return replace(parent, cooldown=pick(COOLDOWNS))
        if mode == 1:
            return replace(parent, default=pick(MOVES))
        if not rules or mode == 2:
            rules.insert(rng.randrange(len(rules)+1), rule())
        elif mode == 3:
            rules.pop(i)
        elif mode == 4:
            rng.shuffle(rules)
        elif mode == 5:
            rules[i:] = other.rules[rng.randrange(len(other.rules)+1):]
        else:
            key, above, t, action = rules[i]
            if mode == 6:
                key = pick(tuple(domain))
            if mode == 7:
                above = not above
            if mode == 8:
                action = pick(MOVES)
            if mode in (6, 9):
                t = pick(domain[key])
            rules[i] = key, above, t, action
        return replace(parent, rules=tuple(rules[:5]))

    scores = {}
    elite = seeds(full)
    for generation in range(8):
        batch = list(elite) if not generation else []
        while len(batch) < 16:
            p = random_program() if not generation or rng.random() < .2 else mutate(pick(elite), pick(elite))
            if p not in scores and p not in batch:
                batch.append(p)
        for p in batch:
            scores[p] = score(p)
        elite = sorted(scores, key=scores.get, reverse=True)[:6]
    return scores


def cases(templates, start, count):
    for seed in range(start, start+count):
        w, jobs, _ = scenario(templates, 'train', seed)
        held, _ = static(w, jobs)
        yield w, jobs, max(r.rate for r in held.values())


def fitness(p, batch):
    return fmean(utility(run(w, jobs, w.initial, control=Controller(p)).rate, best)
                 for w, jobs, best in batch) - .001*len(p.rules)


def search():
    templates = profiles()
    train = list(cases(templates, 60000, 64))
    validation = list(cases(templates, 61000, 192))
    winners = {}
    for name, full in [('full', True), ('reduced', False)]:
        scores = evolve(Random(731), full, lambda p: fitness(p, train))
        elite = sorted(scores, key=scores.get, reverse=True)[:6]
        finalists = dict.fromkeys(elite)
        for p in elite:
            for i in range(len(p.rules)):
                finalists[replace(p, rules=p.rules[:i]+p.rules[i+1:])] = None
        valid = {p: fitness(p, validation) for p in finalists}
        winner = max(valid, key=valid.get)
        winners[name] = asdict(winner)
        print(name, winner, valid[winner], flush=True)
        records = [dict(program=asdict(p), train=scores.get(p), validation=valid.get(p))
                   for p in dict.fromkeys([*scores, *valid])]
        (OUT/f'{name}.json').write_text(json.dumps(records, allow_nan=False, indent=2)+'\n')
    payload = (json.dumps(winners, indent=2)+'\n').encode()
    (OUT/'programs.json').write_bytes(payload)
    print(sha256(payload).hexdigest())


if __name__ == '__main__':
    OUT.mkdir(exist_ok=True)
    search()
