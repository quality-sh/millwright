"""One fresh Node/Chromium process per arm, with paired, isolated caches."""
import json
from pathlib import Path
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic

ROOT = Path(__file__).resolve().parent
MODES = ('fifo','greedy','planned','hybrid')


def check(row, n, expected_hit=None):
    tasks = row['tasks']
    if not 1 <= row['width'] <= 3 or sorted(t['i'] for t in tasks) != list(range(n)):
        raise ValueError('invalid coverage or width')
    if expected_hit is None:
        expected_hit = row['mode']!='fifo' and row['phase']!='cold'
    if row['hit'] != expected_hit:
        raise ValueError('unexpected cache state')
    ends = {t['i']:t['end'] for t in tasks}
    for t in tasks:
        overlap = [r for r in tasks if r['start']<=t['start']<r['end']]
        if not t['start']<t['end'] or len(overlap)>row['width']:
            raise ValueError('overlap')
        if t.get('lock') and sum(r.get('lock')==t['lock'] for r in overlap)>1:
            raise ValueError('exclusivity')
        if 'after' in t and ends[t['after']]>t['start']:
            raise ValueError('predecessor')


def summary(rows):
    result = {}
    for phase in sorted({r['phase'] for r in rows}):
        group = result[phase] = {}
        group_rows = [r for r in rows if r['phase']==phase]
        entries = {(r['block'],r['mode']):r for r in group_rows}
        blocks = sorted({b for b,_ in entries})
        if len(entries)!=len(group_rows) or set(entries)!={(b,m) for b in blocks for m in MODES}:
            raise ValueError('expected one measurement per policy and block')
        for mode in MODES:
            runs = [entries[b,mode] for b in blocks]
            metrics = ('total_ms','queue_ms','scan_ms','persist_ms','planning_ms','decision_ms')
            stats = group[mode] = {k:median(r[k] for r in runs) for k in metrics}
            for ref in MODES:
                baseline = [entries[b,ref]['total_ms'] for b in blocks]
                delta = [t-r['total_ms'] for t,r in zip(baseline,runs)]
                stats['vs_'+ref] = dict(wins=sum(d>0 for d in delta), saved_ms=sum(delta),
                                        fraction_saved=sum(delta)/sum(baseline))
    return result


def measure(blocks):
    rows = []
    with TemporaryDirectory() as d:
        for block in blocks:
            for phase in ('cold','warm','shock'):
                for offset in (0,1,3,2):
                    mode = MODES[(block+offset)%4]
                    path = Path(d)/f'{mode}-{block}.json'
                    start = monotonic()
                    raw = subprocess.check_output(['node','hybrid-run.mjs',mode,phase,str(block),path],
                                                  cwd=ROOT,timeout=60)
                    elapsed = (monotonic()-start)*1000
                    row = dict(json.loads(raw),total_ms=elapsed)
                    check(row,36)
                    rows.append(row)
    return rows


def main():
    rows = measure(range(4))
    (ROOT/'data/hybrid.json').write_text(json.dumps(rows,allow_nan=False)+'\n')
    (ROOT/'hybrid.json').write_text(json.dumps(summary(rows),indent=2,allow_nan=False)+'\n')


if __name__ == '__main__':
    main()
