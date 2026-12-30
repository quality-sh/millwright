"""Compile the standalone Rust policy and check every tick against Python."""
import json
import subprocess
import tempfile
from pathlib import Path
from random import Random

from contest import decode, load, PROGRAM_HASH
from discovery import OUT, Controller
from simulator import Sample


def vectors():
    rng = Random(5275)
    program = decode(load(OUT/'programs.json', PROGRAM_HASH)['full'])
    for limit in (1, 2, 7, 32, 64, 128):
        for _ in range(8):
            ctl = Controller(program)
            n = rng.randint(1, limit)
            done = 0
            for now in range(1, 101):
                active = min(limit, max(1, n+rng.choice((-1, 0, 0, 0, 1))))
                done += rng.choice((0, 0, 1, 3))
                age = rng.choice((0., .39999, .4, rng.random()))
                stall = rng.choice((0., .59999, .6, rng.random()))
                memory = rng.choice((.1, .5, .77999, .78, rng.random()))
                v = Sample(now, done, 50, active, n, 1, limit, .2, stall, memory, age, 0, 0., 5.*now)
                expected = ctl(v)
                yield now, done, active, n, limit, memory, age, stall, expected
                n = expected


def main():
    source = OUT/'controller.rs'
    test = '''
mod controller;
use controller::{Controller, Reading};
use std::hint::black_box;
use std::time::Instant;

fn main() {
    let mut state = Controller::default();
    let mut samples = Vec::new();
    for line in std::io::stdin().lines() {
        let line = line.unwrap();
        let mut fields = line.split_whitespace();
        let mut field = || fields.next().unwrap();
        let s = Reading {
            second: field().parse().unwrap(), done: field().parse().unwrap(),
            active: field().parse().unwrap(), target: field().parse().unwrap(),
            limit: field().parse().unwrap(), memory: field().parse().unwrap(),
            age: field().parse().unwrap(), stall: field().parse().unwrap(),
        };
        if s.second == 1 { state = Controller::default(); }
        assert_eq!(state.suggest(s), field().parse::<usize>().unwrap(), "tick {}", samples.len());
        samples.push(s);
    }
    let start = Instant::now();
    for _ in 0..1000 {
        for &s in &samples {
            if s.second == 1 { state = Controller::default(); }
            black_box(state.suggest(black_box(s)));
        }
    }
    println!("{} {} {}", samples.len(), std::mem::size_of::<Controller>(),
             start.elapsed().as_nanos() as f64 / (samples.len() * 1000) as f64);
}
'''
    with tempfile.TemporaryDirectory() as d:
        folder = Path(d)
        (folder/'controller.rs').write_bytes(source.read_bytes())
        (folder/'main.rs').write_text(test)
        subprocess.run(['rustc', '--edition=2021', '-O', '-Dwarnings', 'main.rs'], cwd=d, check=True)
        data = ''.join(' '.join(map(str, row))+'\n' for row in vectors())
        output = subprocess.check_output([str(folder/'main')], cwd=d, input=data, text=True)
    count, size, nanos = output.split()
    report = dict(matched=int(count), state_bytes=int(size), ns_per_decision=float(nanos))
    (OUT/'rust.json').write_text(json.dumps(report, indent=2)+'\n')
    print(report)


if __name__ == '__main__':
    main()
