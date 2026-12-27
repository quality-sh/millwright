"""Supervise one command from outside its fresh cgroup v2."""
import json, os, subprocess, sys, time
from pathlib import Path
from collections import Counter

output, group, *cmd = sys.argv[1:]
cg = Path(group)
def read(file):
    return (cg/file).read_text().strip()

def stats(file):
    return {k:int(v) for k,v in (line.split() for line in read(file).splitlines())}

assert [read(f) for f in ('memory.max','memory.swap.max','cpu.max')] == ['8589934592','0','200000 100000']
peak = Counter()
ticks = {}
identities = Counter()
reason = None
start = time.monotonic()
p = subprocess.Popen(['bash','-ec','echo $$ | sudo tee "$1/cgroup.procs" >/dev/null; shift; exec taskset -c 0,1 "$@"','child',group,*cmd])
out=os.environ['OUT']
sampled=False
while p.poll() is None:
    if stats('memory.events')['oom_kill'] or time.monotonic()-start > 360:
        reason = 'oom_kill' if stats('memory.events')['oom_kill'] else 'timeout'
        break
    if not sampled and Path(out+'.ready').exists():
        sampled=True
        with open(out+'.park','w') as f:
            subprocess.run(['sudo','python3','bench/sample.py',group,out],stdout=f,check=True)
    counts = Counter()
    for pid in set(read('cgroup.procs').split()):
        proc = Path('/proc')/pid
        try:
            args = (proc/'cmdline').read_bytes()
            name = (proc/'exe').readlink().name.lower()
            comm = (proc/'comm').read_text().strip()
            role = 'other'
            if name == 'node':
                role = 'node'
            elif any(k in name for k in ('chrome','headless','chromium')) or b'--type=' in args:
                counts['chrome'] += 1
                role = 'renderer' if b'--type=renderer' in args or 'renderer' in comm.lower() else 'aux' if b'--type=' in args else 'browser'
            identities[name+':'+comm+':'+role] += 1
            counts[role] += 1
            stat = (proc/'stat').read_text().rsplit(')',1)[1].split()
            ticks[pid] = role,int(stat[11])+int(stat[12])
            if role in ('node','browser'):
                peak[role+'FD'] = max(peak[role+'FD'],len(os.listdir(proc/'fd')))
        except OSError:
            pass
    peak |= counts
    time.sleep(.15)
wall = time.monotonic()-start
subprocess.run(['sudo','tee',str(cg/'cgroup.kill')],input=b'1\n',check=True,stdout=subprocess.DEVNULL)
rc = p.wait()
cpu = Counter()
for role,n in ticks.values():
    cpu[role] += n/os.sysconf('SC_CLK_TCK')
result = dict(wall=wall, exit=rc, reason=reason, peak=peak, sampledCPU=cpu, identities=identities, memoryPeak=int(read('memory.peak')),
              events=stats('memory.events'), cpu=stats('cpu.stat'), fdLimit=os.sysconf('SC_OPEN_MAX'),
              pressure={r:read(r+'.pressure') for r in ('cpu','memory','io')})
Path(output).write_text(json.dumps(result,indent=2))
print('HIGHW',json.dumps(result),flush=True)
sys.exit(124 if reason else rc)
