import json
import os
from pathlib import Path
import subprocess
import sys

from selenium_events import emit
from webdriver_manager.chrome import ChromeDriverManager

pytest = [sys.executable, '-B', '-m', 'pytest', '-p', 'selenium_events', '-p', 'no:cacheprovider']
subprocess.run([*pytest, '--collect-only'], check=True)
cases = json.loads(Path('cases.json').read_text())
width = int(os.environ['W'])
if len(set(cases)) != len(cases) or len(cases) != 8 or width % len(cases):
    raise RuntimeError(cases)
catalog = cases * (width // len(cases))
ChromeDriverManager().install()
emit(catalog=catalog)
children = [subprocess.Popen([*pytest, case], env=dict(os.environ, SLOT=str(i)))
            for i, case in enumerate(catalog)]
failed = any([child.wait() != 0 for child in children])
emit(verdict='failed' if failed else 'passed')
sys.exit(int(failed))
