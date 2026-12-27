"""Summarize downloaded resource samples and worker hook journals."""
from collections import Counter
from pathlib import Path
import json, math, sys

def summarize(file):
    data = json.loads(file.read_text())
    prefix = file.with_suffix('')
    steps = prefix if prefix.name.startswith('steps-') else prefix.with_suffix('.steps')
    journal = Path(str(steps)+'.journal')
    reports = json.loads(steps.read_text()) if steps.exists() else {}
    events = [json.loads(row) for row in journal.read_text().splitlines()] if journal.exists() else []
    tests = reports.get('tests', [e for e in events if 'status' in e])
    outcome = Counter(t['status'] for t in tests)
    times = sorted(t['end']-t['start'] for t in tests if t['status']=='passed' and t['end'] and t['start'])
    def percentile(p):
        return times[math.ceil(p*len(times))-1] if times else '-'
    starts = {e['id']:e['start'] for e in events if e.get('start')}
    ends = {t['id']:t['end'] for t in tests if t.get('end')}
    changes = Counter()
    for key,start in starts.items():
        changes[start] += 1
        if key in ends:
            changes[ends[key]] -= 1
    active = highest = 0
    for t in sorted(changes):
        active += changes[t]
        highest = max(active,highest)
    peak = data['peak']
    wall = data['wall']
    cpu = data['cpu']['usage_usec']/1e6
    print(prefix.name, outcome['passed'], round(wall,2), round(60*outcome['passed']/wall,1),
          percentile(.5), percentile(.95), round(cpu,2), round(50*cpu/wall,1), round(data['memoryPeak']/2**20,2),
          data['events']['oom_kill'], highest if starts else '-', *(peak.get(k,0) for k in ['node','chrome','renderer']),
          round(reports.get('loopP95Ms',0),1), data['exit'], data['reason'], dict(outcome))

print('arm pass wall_s tests/min p50ms p95ms CPU_s %capacity peakMiB kills overlap Node Chrome renderer ELp95 exit reason outcomes')
for root in sys.argv[1:]:
    for file in sorted(Path(root).rglob('*.resources')):
        summarize(file)
