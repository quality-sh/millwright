import json,os,sys,time
from pathlib import Path
from collections import Counter
cg=Path(sys.argv[1]); out=sys.argv[2]
def snapshot(pss=False):
    ticks=Counter(); mem=Counter(); counts=Counter()
    for pid in set((cg/'cgroup.procs').read_text().split()):
        p=Path('/proc')/pid
        try:
            args=(p/'cmdline').read_bytes(); name=(p/'exe').readlink().name.lower(); comm=(p/'comm').read_text().lower()
            role='other'
            if name=='node': role='node'
            elif b'--type=renderer' in args or 'renderer' in comm: role='renderer'
            elif b'--type=gpu-process' in args or 'gpu' in comm: role='gpu'
            elif ('chrome' in name or 'headless' in name) and b'--type=' not in args: role='browser'
            stat=(p/'stat').read_text().rsplit(')',1)[1].split()
            ticks[role]+=int(stat[11])+int(stat[12]); counts[role]+=1
            if pss: mem[role]+=int((p/'smaps_rollup').read_text().split('\nPss:')[1].split()[0])
        except FileNotFoundError: pass
    return ticks,mem,counts
_,mem,counts=snapshot(True)
with (cg/'memory.peak').open('r+') as peak:
    try: peak.write('0\n');peak.flush();peak.seek(0)
    except OSError: pass
    def cpu(): return int((cg/'cpu.stat').read_text().split()[1])
    a,_,ca=snapshot(); u=cpu(); t=time.monotonic();Path(out+'.go').touch()
    while not Path(out+'.end').exists() and time.monotonic()-t<15: time.sleep(.004)
    sec=time.monotonic()-t; used=cpu()-u; b,_,cb=snapshot(); b.subtract(a)
    print(json.dumps(dict(seconds=sec,cpuUsec=used,ticks=b,hz=os.sysconf('SC_CLK_TCK'),pssKiB=mem,procs=[counts,ca,cb],peak=int(peak.read()))))
