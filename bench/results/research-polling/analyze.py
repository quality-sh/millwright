"""Run at worktree root with original bench/results path and downloaded trace zip."""
import collections, json, re, sys, zipfile
from pathlib import Path

def steps(run, name, data):
    tests = json.loads(data)['tests']
    duration = sum(t['duration'] for t in tests)
    flat = [s for t in tests for s in t['steps']]
    exp = [s['duration'] for s in flat if s['category'] == 'expect']
    actions = [s['duration'] for s in flat if s['title'].startswith(('Click ', 'Fill ', 'Wait for '))]
    print(run, name, len(tests), duration, len(exp), sum(exp), sum(d >= 100 for d in exp),
          round(100*sum(exp)/duration,2), round(100*sum(actions)/duration,2))

print('run arm tests test_ms expects expect_ms expects_ge100 expect_pct click_fill_wait_pct')
for run in ('52041225983', '52041261767'):
    for f in sorted((Path(sys.argv[1])/('oss-'+run)).glob('*/steps-*.json')):
        if f.name.startswith(('steps-stock-', 'steps-millwright-')):
            steps(run, f.stem, f.read_bytes())

z = zipfile.ZipFile(sys.argv[2])
for name in z.namelist():
    if name.startswith('steps-'):
        steps('52044097833', name, z.read(name))
for arm in ('cpu-stock-w6/', 'cpu-millwright-w6/'):
    hits = collections.Counter()
    samples = 0
    frames = collections.Counter()
    for name in z.namelist():
        if not name.startswith(arm):
            continue
        if name.endswith('.cpuprofile'):
            data = json.loads(z.read(name))
            counts = collections.Counter(data['samples'])
            samples += counts.total()
            for node in data['nodes']:
                frame = node['callFrame']
                if 'lazyPaintDriver' in frame['url'] or frame['functionName'] in (
                        '_expectInternal','retryWithProgressAndBackoff','retryWithProgressAndTimeouts','_retryAction'):
                    hits[frame['functionName']] += counts[node['id']]
        if name.endswith('.json'):
            with z.open(name) as f:
                for line in f:
                    if b'AnimationFrame' in line or b'BeginFrame' in line:
                        frames.update(re.findall(rb'"name":"([^"]*(?:AnimationFrame|BeginFrame)[^"]*)"', line))
    print(arm, 'node samples', samples, 'self samples', hits, 'trace events', frames.most_common(10))
