"""Experiment 10: jointly evolve a width rule and a ready-queue ranking rule."""
from dataclasses import asdict, dataclass, replace
from hashlib import sha256
import json
from math import ceil
from random import Random
from statistics import fmean
from typing import NamedTuple

from decisions import scenario
from discovery import Controller, Program, utility
from simulator import Job, run
from synthesis import ROOT, profiles

OUT = ROOT/'joint'


class Hint(NamedTuple):
    key: int
    cpu: bool
    after: int | None = None
    lock: int | None = None


@dataclass(frozen=True)
class Rule:
    start: float = 2
    age: float = .4
    stall: float = .6
    cooldown: int = 2
    grow: str = 'add'
    mix: float = 0
    window: int = 1
    duration: int = 0

    def controller(self):
        rules = (('age',True,self.age,'halve'),('stall',True,self.stall,'hold'))
        return Controller(Program(rules,self.grow,self.cooldown))


BASE = Rule()
GREEDY = replace(BASE,mix=1,window=128,duration=1)


class Dispatcher:
    def __init__(self, rule, hints, cores):
        self.rule, self.hints = rule, hints
        self.local = ceil(rule.mix*cores)
        self.done = set()
        self.times = {}

    def eligible(self, queue, active):
        busy = {self.hints[i].lock for i in active}
        ready = []
        for i in queue:
            h = self.hints[i]
            if h.after is not None and h.after not in self.done:
                continue
            if h.lock is not None and h.lock in busy:
                continue
            ready.append(i)
            if len(ready)>=self.rule.window:
                break
        return ready

    def pick(self, ready, active):
        if self.local:
            cpu = sum(self.hints[i].cpu for i in active)<self.local
            ready = [i for i in ready if self.hints[i].cpu==cpu] or ready
        if not self.rule.duration:
            return ready[0]
        return max(ready,key=lambda i:self.rule.duration*self.times.get(self.hints[i].key,2.))

    def complete(self, i, elapsed):
        self.done.add(i)
        key = self.hints[i].key
        self.times[key] = .65*self.times.get(key,elapsed)+.35*elapsed


def execute(case, rule, fixed=False, trace=None):
    w,jobs,hints = case
    width = min(w.limit,ceil(rule.start*w.cores))
    return run(w,jobs,width,control=None if fixed else rule.controller(),trace=trace,
               dispatch=Dispatcher(rule,hints,w.cores))


def workload(templates, seed, group):
    rng = Random(f'joint-{seed}')
    split = group if group in ('quota','shock','tails','combined') else 'same'
    world,raw,_ = scenario(templates,split,seed)
    if group=='train':
        world = replace(world,contention=rng.uniform(0,.06),actual_memory=rng.uniform(.9,1.22))
    n = rng.choice((48,72,96)) if group=='train' else rng.choice((72,96,120))
    n = min(n,len(raw))
    share = rng.choice((.25,.5,.75,1.))
    noisy = .35 if group=='noisy' else rng.choice((0.,.08,.16))
    if group=='server':
        world = replace(world,servers=1)
    labels = [(k/12<share, rng.random()<noisy) for k in range(12)]
    types = [i%12 for i in range(n)]
    if group=='clustered' or (group!='shuffled' and rng.random()<.4):
        types.sort()
    else:
        rng.shuffle(types)
    jobs, hints = [], []
    for i,key in enumerate(types):
        cpu,flip = labels[key]
        j = raw[i]
        size = (j.cpu+j.delay+j.service)*(.65+.175*(key%6))
        local = size*rng.uniform(*((.56,.93) if cpu else (.02,.15)))
        service = (size-local)*(.9 if group=='server' else rng.uniform(.12,.65))
        jobs.append(Job(local,size-local-service,service))
        hints.append(Hint(key,cpu!=flip,i-8 if i>=8 and i%11==0 else None,
                          1 if key==4 else None))
    return world,jobs,hints


DOMAIN = dict(start=(1,1.5,2,3,4), age=(.25,.35,.4,.5,.65,.8),
              stall=(.25,.4,.6,.8,.95),cooldown=(1,2,3,5),grow=('add','grow','hold'),
              mix=(0,.5,1,1.5,2,3),window=(1,4,12,32,128),duration=(-1,0,1))


def batch(templates,start,n):
    for seed in range(start,start+n):
        case = workload(templates,seed,'train')
        best = max(execute(case,replace(BASE,start=m),True).rate for m in (1,2,4,8))
        yield case,best


def fitness(rule,cases):
    return fmean(utility(execute(case,rule).rate,best) for case,best in cases)


def search():
    templates = profiles()
    training = list(batch(templates,111000,48))
    validation = list(batch(templates,112000,96))
    rng = Random(1031)
    scores = {}
    elite = [BASE,GREEDY]
    for generation in range(8):
        pool = list(elite) if generation==0 else []
        while len(pool)<16:
            a,b = rng.choices(elite,k=2)
            fields = dict(vars(a))
            if rng.random()<.35:
                fields.update(mix=b.mix,window=b.window,duration=b.duration)
            keys = list(DOMAIN)
            for k in rng.sample(keys,rng.choice([1,1,2,3,len(keys)])):
                fields[k] = rng.choice(DOMAIN[k])
            child = Rule(**fields)
            if child not in scores and child not in pool:
                pool.append(child)
        for rule in pool:
            scores[rule] = fitness(rule,training)
        elite = sorted(scores,key=scores.get,reverse=True)[:8]
    finalists = {r:fitness(r,validation) for r in elite}
    winner = max(finalists,key=finalists.get)
    OUT.mkdir(exist_ok=True)
    records = [dict(rule=asdict(r),train=v,validation=finalists.get(r)) for r,v in scores.items()]
    (OUT/'search.json').write_text(json.dumps(records,indent=2)+'\n')
    raw = (json.dumps(asdict(winner),indent=2)+'\n').encode()
    (OUT/'winner.json').write_bytes(raw)
    print(winner,finalists[winner],sha256(raw).hexdigest())


if __name__=='__main__':
    search()
