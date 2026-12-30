"""Cold process comparison with real Chromium on one logical CPU."""
import json
import os
from statistics import fmean, median
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic

from hybrid_bench import ROOT, check
from joint_eval import HASH, load

MODES = ('fixed','width','rank','hand','joint','maxGreedy')


def validate(row):
    check(row,36,expected_hit=False)
    bound = 3 if row['mode']=='maxGreedy' else 2
    for task in sorted(row['tasks'],key=lambda t:t['start']):
        at = task['start']
        target = bound
        for sample in row['samples']:
            if sample['ms']<=at:
                target = sample['width']
        active = sum(t['start']<=at<t['end'] for t in row['tasks'])
        if not active<=target<=3:
            raise ValueError('admission outside current target')
    return sorted((t['i'],t['key'],t['rep'],t.get('after'),t.get('lock')) for t in row['tasks'])


def summarize(rows):
    report = {}
    for name in MODES:
        runs = [r for r in rows if r['mode']==name]
        report[name] = dict(total_ms=sum(r['total_ms'] for r in runs),
                            median_ms=median(r['total_ms'] for r in runs),
                            body_ms=fmean(t['body_ms'] for r in runs for t in r['tasks']),
                            queue_ms=sum(r['queue_ms'] for r in runs),
                            median_scan_ms=median(r['scan_ms'] for r in runs),
                            median_dispatch_ms=median(r['decision_ms'] for r in runs))
    return report


def main():
    load(ROOT/'joint/winner.json',HASH)
    rows = []
    with TemporaryDirectory() as d:
        for block in range(4):
            phase = 'cold' if block<2 else 'shock'
            catalog = None
            for offset in (0,1,5,2,4,3):
                name = MODES[(block+offset)%6]
                file = f'{d}/{block}-{name}.json'
                start = monotonic()
                raw = subprocess.check_output(['node','hybrid-run.mjs',name,phase,str(block),file],
                                              cwd=ROOT,env=dict(os.environ,MW_JOINT_PROBE='1'),timeout=60)
                elapsed = (monotonic()-start)*1000
                row = dict(json.loads(raw),total_ms=elapsed)
                actual = validate(row)
                if catalog is not None and catalog!=actual:
                    raise ValueError('unpaired work')
                catalog = actual
                rows.append(row)
    (ROOT/'joint/browser.json').write_text(json.dumps(rows,allow_nan=False)+'\n')
    (ROOT/'joint/browser-report.json').write_text(json.dumps(summarize(rows),indent=2)+'\n')


if __name__=='__main__':
    main()
