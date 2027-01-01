import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from score import CHROME, events


HERE = Path(__file__).resolve().parent


class PytestEvidence(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.env = dict(os.environ, MW_RESULT=str(self.root/'cell'), W='16', ARM='chromedriver',
                        CFT=CHROME, PYTHONPATH=str(HERE), SLOT='0', SE_CHROMEDRIVER=sys.executable)

    def test_collection_substitution_stops_before_test_execution(self):
        self.env.pop('SLOT')
        (self.root / 'test_cases.py').write_text('''
import pytest
from pathlib import Path

@pytest.mark.parametrize('i', range(8))
def test_other(i):
    Path('executed').touch()
''')
        proc = subprocess.run([sys.executable, '-B', HERE / 'selenium_matrix.py'], cwd=self.root,
                              env=self.env, text=True, capture_output=True)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(len(json.loads((self.root/'cell.cases.json').read_text())), 8)
        self.assertFalse((self.root/'executed').exists())

    def test_plugin_binds_driver_browser_and_worker_timestamps(self):
        (self.root / 'test_report.py').write_text('''
import os
import pytest
from types import SimpleNamespace

@pytest.fixture
def driver():
    capabilities = dict(browserVersion=os.environ['CFT'], chrome=dict(chromedriverVersion=os.environ['VERSION']))
    return SimpleNamespace(capabilities=capabilities, service=SimpleNamespace(process=SimpleNamespace(pid=os.getpid())))

def test_report(driver):
    assert driver
''')
        for version, executable, valid in [(CHROME, sys.executable, True), ('0.0.0.0', sys.executable, False),
                                            (CHROME, '/bin/false', False)]:
            result = self.root/'cell.events'
            result.unlink(missing_ok=True)
            subprocess.run([sys.executable, '-B', '-m', 'pytest', '-p', 'selenium_events', '-q'],
                           env=dict(self.env, VERSION=version, SE_CHROMEDRIVER=executable),
                           cwd=self.root, check=True, capture_output=True)
            session, row = events(result)
            self.assertEqual(session['slot'], row['attemptKey'])
            self.assertEqual(session['browser'], CHROME)
            self.assertEqual(session['driver'], version)
            self.assertEqual(session['fatal'], not valid)
            self.assertLessEqual(row['start'], row['bodyStart'])
            self.assertLessEqual(row['bodyEnd'], row['end'])


if __name__ == '__main__':
    unittest.main()
