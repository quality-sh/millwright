import re
from pathlib import Path

tokens = re.compile(r''''"'|r(?P<h>#+)".*?"(?P=h)|"(?:\\.|[^"\\])*"|//[^\n]*|/\*''', re.S)
errors = []
for crate in ['millwright-engine', 'millwright-webdriver']:
    for path in (Path('crates') / crate / 'src').rglob('*.rs'):
        text = path.read_text()
        for token in tokens.finditer(text):
            if token[0].startswith('/') and not re.fullmatch(r'// @provenance \S.+', token[0]):
                errors.append(f'{path}:{text.count(chr(10), 0, token.start()) + 1}: comment')

for package in ['millwright', 'millwright-runner', 'millwright-effect']:
    for folder in ['bin', 'src', 'test', 'bench']:
        for path in (Path('packages') / package / folder).rglob('*'):
            if path.suffix not in {'.ts', '.js', '.mjs', '.cjs', '.mts'}:
                continue
            if path.name == 'patchLoader.ts' or re.search(r'_compile|replaceExact|playwright(?:-core)?/lib/', path.read_text()):
                errors.append(f'{path}: private Playwright hook')
if errors:
    raise SystemExit('\n'.join(errors))
print('Zero-patch and Rust comment checks passed')
