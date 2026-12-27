import json, re
from pathlib import Path

print('App | Run | W | Semi-space | Minor collections | Total duration ms | Pass')
print('---|---|---|---|---|---|---')
for run in ['52158612015','52158612262']:
    folder = next(Path('raw',run).rglob('results.json')).parent
    data = json.loads((folder/'results.json').read_bytes())
    for row in data['rows']:
        logs = [f for f in folder.glob('*.log') if row['arm'] in f.name.split('-')]
        for log in logs:
            text = log.read_text(errors='replace')
            if '--require' not in text: continue
            for count, duration in re.findall(r'\[minor-gc\] pid=\d+ count=(\d+) durationMs=([\d.]+)',text):
                print(data['meta']['targetApp'],run,row['workers'],row['arm'],count,duration,row['strictPass'],sep=' | ')
