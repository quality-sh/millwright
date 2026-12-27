import sys, subprocess as sp
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

def collect(run):
    dst = Path('raw') / run
    dst.mkdir(parents=True, exist_ok=True)
    if '--watch' in sys.argv:
        with (dst/'watch.log').open('w') as f:
            sp.run(['gh','run','watch',run,'--interval','30','--exit-status'],stdout=f)
    code = sp.call(['gh','run','download',run,'-p','oss-bench-*','-D',str(dst)])
    print(run, code, list(dst.rglob('results.json')), flush=True)

with ThreadPoolExecutor(8) as pool:
    list(pool.map(collect,[x for x in sys.argv if x.isdigit()]))
