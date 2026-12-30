import json
import os
import subprocess
import sys

from selenium_events import cases_file, emit

pytest = [sys.executable, '-B', '-m', 'pytest', '-p', 'selenium_events', '-p', 'no:cacheprovider']
subprocess.run([*pytest, '--collect-only'], check=True)
cases = json.loads(cases_file.read_text())
width = int(os.environ['W'])
if len(set(cases)) != len(cases) or len(cases) != 8 or width % len(cases):
    raise RuntimeError(cases)
catalog = cases * (width // len(cases))
emit(catalog=catalog)
children = [subprocess.Popen([*pytest, case], env=dict(os.environ, SLOT=str(i)))
            for i, case in enumerate(catalog)]
failed = any([child.wait() != 0 for child in children])
emit(verdict='failed' if failed else 'passed')
sys.exit(int(failed))
