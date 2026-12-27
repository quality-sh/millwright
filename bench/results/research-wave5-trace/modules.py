import json
from collections import Counter, defaultdict
from pathlib import Path

trace = next(Path('raw/52119651229').rglob('chromium-*.json'))
modules = defaultdict(list)
ticks = Counter()
for line in trace.open():
    if any(key in line for key in ['v8.compileModule','V8.PreParse','V8.ParseProgram']):
        event = json.loads(line.rstrip(',\n'))
        pid = event['pid']
        if event['name']=='v8.compileModule':
            modules[pid].append(event['args']['data'])
        elif event['name'] in ('V8.PreParse','V8.ParseProgram'):
            ticks[pid] += event.get('tdur',0)
print('Renderer PID | Module events | Distinct URLs | Streamed | PreParse + ParseProgram inclusive thread ms')
print('---|---|---|---|---')
for pid, entries in modules.items():
    print(pid,len(entries),len(set(e['url'] for e in entries)),sum(e['streamed'] for e in entries),ticks[pid]/1000,sep=' | ')
