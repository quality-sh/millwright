"""Standalone Rust parity against the frozen Python controller and ranker."""
from pathlib import Path
from random import Random
from tempfile import TemporaryDirectory
import json
import subprocess

from joint import Dispatcher, Hint, OUT, Rule
from joint_eval import HASH, load
from simulator import Sample


def vectors(rule):
    rng = Random(401)
    for cores in (.5,1,1.5,2,4,8,24,64):
        for limit in (1,2,7,32,64,128):
            control = rule.controller()
            width = min(limit,int(rule.start*cores))
            done = 0
            for second in range(1,101):
                active = rng.randint(0,min(limit,width+2))
                done += rng.choice((0,0,1,4))
                memory = rng.choice((.7799,.78,.2,rng.random()))
                age = rng.choice((.34999,.35,.1,rng.random()))
                stall = rng.choice((.59999,.6,.2,rng.random()))
                sample = Sample(second,done,50,active,width,1,limit,.5,stall,memory,age,0,0.,0.)
                target = control(sample)
                n = rng.choice((1,5,31,32,33,64))
                hints = [Hint(i,rng.random()<.5) for i in range(n+active)]
                if second%4==0:
                    hints[:n] = [Hint(i,i>=32) for i in range(n)]
                rank = Dispatcher(rule,hints,cores)
                running = tuple(range(n,n+active))
                choice = rank.pick(rank.eligible(range(n),running),running)
                flags = ''.join('1' if h.cpu else '0' for h in hints[:n])
                local = sum(h.cpu for h in hints[n:])
                yield (cores,limit,second,width,active,done,memory,age,stall,target,local,flags,choice)
                width = target


def main():
    rule = Rule(**load(OUT/'winner.json',HASH))
    data = ''.join(' '.join(map(str, row))+'\n' for row in vectors(rule))
    harness = '''
mod controller;
use controller::{Controller, Reading};
use std::hint::black_box;
use std::time::Instant;
fn main() {
    let mut ctl = Controller::default();
    let mut tests = Vec::new();
    assert_eq!(Controller::choose(1.0,0,&[]),None);
    for line in std::io::stdin().lines() {
        let line = line.unwrap();
        let mut fields = line.split_whitespace();
        let mut next = || fields.next().unwrap();
        let cores: f64 = next().parse().unwrap();
        let s = Reading {limit:next().parse().unwrap(),second:next().parse().unwrap(),
            width:next().parse().unwrap(),active:next().parse().unwrap(),done:next().parse().unwrap(),
            memory:next().parse().unwrap(),age:next().parse().unwrap(),stall:next().parse().unwrap()};
        if s.second==1 {
            ctl = Controller::default();
            assert_eq!(Controller::start(cores,s.limit),s.width);
        }
        assert_eq!(ctl.target(s),next().parse::<usize>().unwrap(),"tick {}",tests.len());
        let local:usize = next().parse().unwrap();
        let flags:Vec<bool> = next().bytes().map(|x|x==b'1').collect();
        assert_eq!(Controller::choose(cores,local,&flags),Some(next().parse().unwrap()));
        tests.push((s,cores,local,flags));
    }
    let start = Instant::now();
    for _ in 0..300 {
        for (s,c,l,f) in &tests {
            if s.second==1 { ctl=Controller::default(); }
            black_box(ctl.target(black_box(*s)));
            black_box(Controller::choose(*c,*l,black_box(f)));
        }
    }
    println!("{} {} {}", tests.len(),std::mem::size_of::<Controller>(),
        start.elapsed().as_nanos() as f64 / (300*tests.len()) as f64);
}
'''
    with TemporaryDirectory() as d:
        (Path(d)/'main.rs').write_text(harness)
        (Path(d)/'controller.rs').write_bytes((OUT/'controller.rs').read_bytes())
        subprocess.run(['rustc','--edition=2021','-Dwarnings','-O','main.rs'],cwd=d,check=True)
        raw = subprocess.check_output(['./main'],cwd=d,input=data,text=True)
    n,size,cost = raw.split()
    report = dict(paired_decisions=int(n),state_bytes=int(size),ns_per_tick_and_pick=float(cost))
    (OUT/'rust.json').write_text(json.dumps(report,indent=2)+'\n')
    print(report)


if __name__=='__main__':
    main()
