import json
from pathlib import Path
from statistics import mean

print('App | Run | Arm | W | Wall s | Node CPU s | p95 ms | cgroup CPU s | Peak MiB')
print('---|---|---|---|---|---|---|---|---')
for file in sorted(Path('raw').rglob('results.json')):
    data = json.loads(file.read_bytes())
    if not isinstance(data,dict) or 'meta' not in data: continue
    meta = data['meta']
    if meta['cpuTrace'] or 'default' in meta['cpuVariants']: continue
    variants = meta['cpuVariants']
    tr = variants.get('treatment-1',{})
    name = tr.get('semi') or tr.get('env',{}).get('MW_BENCH_TIER')
    for w in meta['workersList']:
        rows = [r for r in data['rows'] if r['workers']==w]
        prefix = f"{meta['targetApp']} | {file.parts[1]} |"
        if not name:
            for r in rows:
                print(prefix,r['arm'],'|',w,'|',r['wallSec'],'|',r['diagnostics']['nodeCpuSec'],'|',r['p95Ms'],'|',r['cpuSec'],'|',round(r['peakBytes']/2**20),r.get('failureReason') or 'PASS')
                roles = r['diagnostics']['sampledCpuSec']
                print(r['arm'],r['strictPass'],roles,{k:round(v*100/r['cpuSec'],2) for k,v in roles.items()},file=__import__('sys').stderr)
            continue
        if len(rows)!=4 or not all(r['strictPass'] for r in rows):
            print(prefix,name,'|',w,'| invalid',[(r['arm'],r['failureReason']) for r in rows if not r['strictPass']])
            continue
        def pair(fn):
            a,b = [mean(fn(r) for r in rows if r['arm'].startswith(p)) for p in ['control','treatment']]
            return f'{a:.2f}→{b:.2f} ({100*(b/a-1):+.1f}%)'
        print(prefix,name,'|',w,'|',pair(lambda r:r['wallSec']),'|',pair(lambda r:r['diagnostics']['nodeCpuSec']),'|',pair(lambda r:r['p95Ms']),'|',pair(lambda r:r['cpuSec']),'|',pair(lambda r:r['peakBytes']/2**20))
