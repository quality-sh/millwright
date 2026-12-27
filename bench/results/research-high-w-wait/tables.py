from pathlib import Path
import csv
root=Path(__file__).parent
def rows(path):return list(csv.DictReader((root/path).open()))
park=rows('raw/park.csv');suite=rows('shell/suite.csv')
assert len(park)==63 and len(suite)==21
print('''# Waiting on two vCPUs: results

**Reject quiet-wait as a default.** The five-second low-activity microbenchmark shows real CPU recovery, not RAM recovery. At N64, cutting packed expect from 16.20 to 5.90 mCPU/page frees 0.659 cores. At N128 it frees only 0.249 cores. Pending navigation saves 0.444 and 0.700 cores, respectively. Click is a negative control. The 32 MB GPU budget trial yields 6.162 vs 6.180 MiB PSS/page for N128 expect: insufficient to adopt. Packing, not sleeping, accounts for most of the RAM difference. No parity inference for animation-dependent assertions.

Real SPA W64 spends 2.70% of aggregate test spans asleep after the two status updates, falling to 0.31%. That recovered time overlaps other workers: wall falls 0.16 s while CPU rises 0.21 s. At W128 CPU pressure occupies over 80% of wall and the default deadlines fail. Miniflux has zero selector backoff sleep; it regresses by 2.7–7.0% in wall across W32–128. Browser request timing and API call elapsed time are separate, overlapping proxies, not a causal decomposition. See README for definitions and caveats.

## Journeys: pinned headless shell

Extended = W128 SPA with test/expect 90/20 s instead of 30/5 s. Failed-run p95 includes successes only. Rates on failures are not capacity. No OOMs. Every requested W reached W overlapping hook spans and every packed arm reported all its tests packed.

|App|W|Arm|Pass|Wall s|CPU s|Pass/min|p95 ms|Peak MiB|Frames/s|CDP/s|Parked frames / total|HTTP %|API span %|Selector sleep %|Status tail %|CPU PSI %|
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|''')
for r in suite:
    n=lambda k: float(r[k]); f=lambda k:f'{n(k):.2f}'
    print('|'.join(['',r['app'],r['n'],r['arm'],r['passed']+'/'+r['total'],*[f(k) for k in ['wall','cpu','rate','p95','peak','fps','cdp']],r['parkedFrames']+'/'+r['frames'],f('network'),f"{100*n('apiMs')/n('sumMs'):.2f}" if n('apiMs') else '—',f"{100*n('sleepMs')/n('sumMs'):.2f}",f('tail') if n('ready') else '—',f('psi'),'']))
print('''
## Parked pages

All CPU in mCores/page. PSS and window peak in MiB/page. Frame and CDP rates are group totals. `other` CPU and full-run peak in raw/park.csv.

|N|Wait|Arm|CPU|Node|Browser|GPU|Renderer|PSS|Peak|Frames/s|CDP/s|
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|''')
for r in park:print('|'.join(['',r['n'],r['kind'],r['arm'],*[f'{float(r[k]):.3f}' for k in ['mc','node','browser','gpu','renderer','pss','peak','fps','cdp']],'']))
