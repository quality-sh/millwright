"""Verify both feedback modes across quota, window and guard boundaries."""
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
from random import Random
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from productive import OUT, Feedback, Rule

DIGEST = '2115f826a3c517164623b64b683906c77d36fc2a41f15e0217210db876304e65'


def vectors():
    raw = (OUT/'winner.json').read_bytes()
    assert sha256(raw).hexdigest() == DIGEST
    rule = Rule(**json.loads(raw))
    rng = Random(1500)
    for compare in (True, False):
        for cores in (.5, 1, 1.5, 2, 4, 8, 24, 64):
            for limit in (1, 2, 7, 32, 64, 128):
                policy = Feedback(rule, compare)
                n = min(limit, ceil(rule.start*cores))
                done = total = 0
                for now in range(1, 101):
                    count = rng.choice((0, 1, n, n//2))
                    done += count
                    total += count*rng.uniform(.5, 8)
                    s = SimpleNamespace(now=now, done=done, active=min(limit,n+rng.choice((0,0,1))),
                                        target=n, limit=limit, cpu=rng.choice((.95,rng.random())),
                                        memory=rng.choice((.7,.78,.1,.1) if now%17==0 else (.4,.6)),
                                        age=rng.choice((.35,.34999)) if now%23==0 else .1)
                    n = policy.step(s, total)
                    yield int(compare), cores, *vars(s).values(), total, n


if __name__ == '__main__':
    harness = '''
mod controller;
use controller::{Controller, Reading};
fn main() {
    let mut ctl = Controller::default();
    for (i,line) in std::io::stdin().lines().enumerate() {
        let line = line.unwrap();
        let mut fields = line.split_whitespace();
        let mut next = || fields.next().unwrap();
        let compare = next()=="1";
        let cores = next().parse().unwrap();
        let s = Reading {now:next().parse().unwrap(),done:next().parse().unwrap(),
            active:next().parse().unwrap(),width:next().parse().unwrap(),limit:next().parse().unwrap(),
            cpu:next().parse().unwrap(),memory:next().parse().unwrap(),age:next().parse().unwrap(),
            total:next().parse().unwrap()};
        if s.now==1.0 {
            ctl=Controller::default();
            assert_eq!(Controller::start(cores,s.limit),s.width);
        }
        assert_eq!(ctl.target(s,compare),next().parse::<usize>().unwrap(),"tick {i}");
    }
    println!("{}",std::mem::size_of::<Controller>());
}
'''
    rows = [' '.join(map(str, row)) for row in vectors()]
    with TemporaryDirectory() as tmp:
        (Path(tmp)/'main.rs').write_text(harness)
        (Path(tmp)/'controller.rs').write_bytes((OUT/'controller.rs').read_bytes())
        subprocess.run(['rustc', '--edition=2021', '-Dwarnings', 'main.rs'], cwd=tmp, check=True)
        size = subprocess.check_output(['./main'], cwd=tmp, text=True, input='\n'.join(rows))
    print(len(rows), 'decisions matched;', int(size), 'bytes of state')
