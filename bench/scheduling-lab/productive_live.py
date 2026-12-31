"""Check matched IDs and replay the Rust decisions from the two-VM artifact."""
from collections import Counter
from hashlib import sha256
import json
from math import ceil
from pathlib import Path
from statistics import fmean
from types import SimpleNamespace

from productive import Feedback, OUT, Rule
from verify_productive import DIGEST


def replay(trace, limit):
    raw = (OUT/'winner.json').read_bytes()
    if sha256(raw).hexdigest() != DIGEST:
        raise ValueError('wrong frozen rule')
    rule = Rule(**json.loads(raw))
    controller = Feedback(rule, trace['arm'] == 'F')
    width = min(limit, ceil(rule.start*trace['cores']))
    if width != trace['initial'] or not trace['samples']:
        raise ValueError('invalid pilot or missing samples')
    changes = rollbacks = 0
    for row in trace['samples']:
        s = SimpleNamespace(now=row['ms']/1000, done=row['passed'], target=width,
                            limit=limit, cpu=row['cpu'], memory=row['memory'],
                            active=row['active'], age=row['age'])
        target = controller.step(s, row['total'])
        if target != row['target']:
            raise ValueError(f'wrong target at {s.now}: expected {target}, got {row["target"]}')
        changes += target != width
        # Safety cuts clear the previous window; rollback retains it.
        rollbacks += target < width and controller.previous is not None
        width = target
    return dict(changes=changes, rollbacks=rollbacks)


def summarize(root):
    if (root/'boot').read_text().strip() == (root/'bench-boot').read_text().strip():
        raise ValueError('expected separate hosts')
    rows = []
    catalog = None
    for width in (32, 64, 128):
        for arm in 'DJFH':
            path = root/f'{width}-{arm}.json'
            data = json.loads(path.read_text())
            events = list(map(json.loads, Path(str(path)+'.events').read_text().splitlines()))
            keys = events[0]['keys']
            if catalog is None:
                catalog = keys
            finished = [e for e in events if 'status' in e]
            if (keys != catalog or len(set(keys)) != 129 or len(keys) != 129
                    or Counter(e['attemptKey'] for e in finished) != Counter(keys)
                    or sum(e['status']=='passed' for e in finished) != data['passed']
                    or data['W'] != width or data['arm'] != arm or events[0]['workers'] != width):
                raise ValueError(f'unmatched attempts in {path.name}')
            row = {k:data[k] for k in ('W', 'arm', 'passed', 'elapsed_s', 'cpu_s', 'memory_peak',
                                       'oom_kill', 'peakOverlap', 'body_peak', 'sustained', 'p95',
                                       'chromium', 'playwright', 'valid', 'tests_min')}
            row['clean'] = bool(data['passed']==129 and data['complete_intervals']
                                and data['verdict']=='passed' and not data['exit']
                                and not data['oom_kill'] and not data['retries'] and not data['skipped'])
            if not row['clean'] or min(data['peakOverlap'], data['body_peak']) != width:
                if data['valid'] or data['tests_min']:
                    raise ValueError(f'false qualification in {path.name}')
            row['mean_ms'] = fmean(e['duration'] for e in finished)
            if arm != 'D':
                trace = json.loads(Path(str(path)+'.joint').read_text())
                if trace['arm'] != arm or trace['done'] != 129 or trace['passed'] != data['passed']:
                    raise ValueError(f'unmatched controller accounting in {path.name}')
                row.update(scan_ms=trace['scan_ms'], moves=trace['moves'])
                if arm != 'J':
                    row.update(replay(trace, width))
            rows.append(row)
    return dict(commit=(root/'commit').read_text().strip(), image=(root/'image.txt').read_text().strip(),
                catalog_hash=sha256(json.dumps(catalog).encode()).hexdigest(), rows=rows)


if __name__ == '__main__':
    import sys
    print(json.dumps(summarize(Path(sys.argv[1])), indent=2, allow_nan=False))
