"""Replay narrow hybrid plans from their pre-shock state without fitting again."""
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic

from hybrid_bench import ROOT, check


def main():
    original = json.loads((ROOT/'data/hybrid.json').read_text())
    source = json.loads((ROOT/'data/mix.json').read_text())['source']
    hints = [s['graph'] for s in source]
    records = []
    with TemporaryDirectory() as d:
        fixture = Path(d)/'scenario.json'
        for plan in original:
            if (plan['mode'],plan['phase'],plan['width'])!=('hybrid','shock',2):
                continue
            block = plan['block']
            completed = [task for r in original if r['block']==block and r['mode']=='hybrid'
                         and r['phase'] in ('cold','warm') for task in r['tasks']]
            assert len(completed)==72
            fixture.write_text(json.dumps(dict(hints=hints, completed=completed,
                                               order=plan['initial'],width=plan['width'])))
            for phase in ('warm','shock'):
                variants = ['fixed','feedback','wide']
                if (block//2 + int(phase=='shock'))%2:
                    variants.reverse()
                for variant in variants:
                    start = monotonic()
                    raw = subprocess.check_output(['node','hybrid-run.mjs','hybrid',phase,str(block),
                                                   Path(d)/f'{len(records)}.json',fixture,variant],
                                                  cwd=ROOT,timeout=60)
                    elapsed = (monotonic()-start)*1000
                    row = dict(json.loads(raw),total_ms=elapsed)
                    check(row,36)
                    assert row['initial']==plan['initial']
                    # First dispatch of each type must agree with the original
                    # pre-shock estimate. No shock outcome is fed to a replay.
                    for key in {t['key'] for t in plan['tasks']}:
                        first = min((t for t in plan['tasks'] if t['key']==key),key=lambda t:t['start'])
                        # Subtracting start-relative timestamps incurs roundoff.
                        assert abs(row['priors'][first['i']]-first['prior']) < 1e-9
                    records.append(row)
    if not records:
        raise ValueError('no narrow hybrid shock plan in these measurements')
    (ROOT/'data/width-probe.json').write_text(json.dumps(records,allow_nan=False)+'\n')


if __name__=='__main__':
    main()
