"""python3 analyze.py <download directory>. Recreates CSV tables and run diagnostics."""
from pathlib import Path
from collections import Counter
import math,csv,sys,json
root=Path(sys.argv[1]); rows=[]; tests=[]
def load(p):return json.loads(p.read_text())
def emit(name,data):
    if not data:return
    with (root/(name+'.csv')).open('w') as f:
        w=csv.DictWriter(f,fieldnames=list(data[0]));w.writeheader()
        for r in sorted(data,key=lambda r:(r['app'],r['n'],r['kind'],r['arm'])):w.writerow({k:round(v,4) if isinstance(v,float) else v for k,v in r.items()})
for resource in sorted(root.rglob('*.resources')):
    app,n,arm,kind=resource.stem.split('-');n=int(n);r=load(resource)
    def ext(e):return resource.with_suffix('.'+e)
    meta=dict(app=app,n=n,arm=arm,kind=kind)
    if r['exit'] or r['reason']: print(resource.stem,r['exit'],r['reason'],r['events'])
    if app=='park':
        if not ext('sample').exists() or not ext('park').stat().st_size:print('missing',resource.stem);continue
        d=load(ext('sample'));p=load(ext('park'));s=d['ms']/1000;m=d['counts']
        if p['procs'][1]!=p['procs'][2] or d['done']!=n or abs(p['seconds']-5)>.15:print('check sample',resource.stem,p['procs'],d['done'],p['seconds'])
        cpu={k:v*1000/p['hz']/p['seconds']/n for k,v in p['ticks'].items()}
        rows.append(dict(**meta,mc=p['cpuUsec']/1000/p['seconds']/n,**{k:cpu.get(k,0) for k in ['node','browser','gpu','renderer','other']},pss=sum(p['pssKiB'].values())/1024/n,peak=p['peak']/2**20/n,wholePeak=r['memoryPeak']/2**20,renderers=p['procs'][1].get('renderer',0),fps=m['frames']/s,tx=m['tx']/s,cdp=(m['tx']+m['rx'])/s,release=d['releaseMs']))
        continue
    m=Counter()
    for f in resource.parent.glob(resource.stem+'.meter.*'):m.update(load(f))
    t=load(ext('steps'))['tests'] if ext('steps').exists() else []
    times=sorted(x['end']-x['start'] for x in t if x['status']=='passed' and x['end'] and x['start'])
    duration=sum(x['end']-x['start'] for x in t if x['end'] and x['start'])
    wall=r['wall'];passed=sum(x['status']=='passed' for x in t)
    psi=int(r['pressure']['cpu'].splitlines()[0].split('total=')[1])/1e6
    tests.append(dict(**meta,passed=passed,total=len(t),wall=wall,cpu=r['cpu']['usage_usec']/1e6,rate=60*passed/wall,p95=times[math.ceil(.95*len(times))-1] if times else None,peak=r['memoryPeak']/2**20,fps=m['frames']/wall,tx=m['tx']/wall,cdp=(m['rx']+m['tx'])/wall,psi=100*psi/wall,network=100*m['network']/duration if duration else None,tail=100*m['tail']/duration if duration else None,ready=m['ready'],tailMs=m['tail'],networkMs=m['network'],sumMs=duration,frames=m['frames'],messages=m['tx']+m['rx'],parkedFrames=m['parkedFrames'],sleepMs=m['sleep'],apiMs=m['api'],exit=r['exit'],oom=r['events']['oom_kill']))
emit('park',rows);emit('suite',tests)
print(len(rows),'parked;',len(tests),'suites')
