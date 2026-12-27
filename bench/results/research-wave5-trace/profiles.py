import json
from pathlib import Path

for file in sorted(Path('.').glob('5*-cpu-*.json')):
    profile = json.loads(file.read_bytes())
    print('##',file.stem)
    node = profile['node']
    print('\nNode non-idle samples:',node['samples'])
    print('\n'+', '.join(f'{k} {v:.2f}%' for k,v in node['groups'].items()))
    print('\nSelf sample % | Frame\n---:|---')
    for frame,p in node['top'].items():
        print(f'{p:.3f} | `{frame}`')
    print()
    for process in profile['chrome']:
        for role, data in process.items():
            print(f"**{role}** ({data['seconds']} covered thread seconds):",
                  ', '.join(f'{k} {v:.3f}%' for k,v in data['groups'].items()))
            print('\nLeading exclusive slices:',', '.join(f'`{k}` {v:.3f}%' for k,v in list(data['top'].items())[:10]))
