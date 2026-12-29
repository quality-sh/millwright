"""Produce Behat scenario-list locators, never copies of feature files."""
import hashlib
from pathlib import Path


def select(root):
    cases = []
    for area in ('course', 'mod/assign', 'mod/forum'):
        for path in (root / 'public' / area / 'tests/behat').glob('*.feature'):
            tags, inherited = set(), set()
            for line, raw in enumerate(path.read_text().splitlines(), 1):
                text = raw.strip()
                if text.startswith('@'):
                    tags.update(text.split())
                elif text.startswith('Feature:'):
                    inherited, tags = tags, set()
                elif text.startswith(('Scenario:', 'Scenario Outline:', 'Examples:', 'Background:')):
                    active = tags | inherited
                    if (text.startswith('Scenario:') and '@javascript' in active
                            and not active.intersection({'@app', '@_file_upload', '@_only_local'})):
                        cases.append(f'{path.relative_to(root)}:{line}')
                        break
                    tags.clear()
    assert len(cases) >= 64, len(cases)
    return sorted(cases, key=lambda s: hashlib.sha256(s.encode()).digest())[:64]


if __name__ == '__main__':
    import sys
    print('\n'.join(select(Path(sys.argv[1]))))
