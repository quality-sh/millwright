import json
import re
import subprocess
from pathlib import Path

rust = re.compile(r'''\x27"\x27|[bc]?r(?P<h>\#*)".*?"(?P=h)|"(?:\\.|[^"\\])*"|//[^\n]*|/\*''', re.S)
directive = re.compile(r'// @provenance (rule|verifies|verification|requirement|resolution): \S+')
hook = re.compile(r'patchLoader|\b_compile\b|replaceExact|(?:v8CodeCachePool|packedRendererPool|browserPool|asyncContext)\.[cm]?js|playwright(?:-core)?/lib/')
errors = []
paths = subprocess.check_output(['git', 'ls-files', '-co', '--exclude-standard', '-z']).decode().split('\0')
for name in filter(None, paths):
    path = Path(name)
    if not path.is_file() or path.resolve() == Path(__file__).resolve():
        continue
    if path.suffix not in {'.js', '.jsx', '.ts', '.tsx', '.cjs', '.mjs', '.mts', '.cts', '.py', '.rs', '.sh', '.yml', '.yaml'}:
        continue
    text = path.read_text()
    if hook.search(name) or hook.search(text):
        errors.append(f'{name}: private Playwright hook')
    if not re.match(r'crates/millwright-(engine|webdriver|scheduler)/(src|tests)/', name):
        continue
    if path.suffix == '.rs':
        for token in rust.finditer(text):
            if token[0].startswith('/') and not directive.fullmatch(token[0]):
                errors.append(f'{name}:{text.count(chr(10), 0, token.start()) + 1}: comment')
    if path.suffix == '.js':
        scan = "const c=[];require('acorn').parse(require('fs').readFileSync(0,'utf8'),{ecmaVersion:'latest',sourceType:'module',onComment:c});console.log(JSON.stringify(c))"
        for token in json.loads(subprocess.check_output(['node', '-e', scan], input=text.encode())):
            if token['type'] != 'Line' or not directive.fullmatch('//' + token['value']):
                errors.append(f'{name}: comment')
if errors:
    raise SystemExit('\n'.join(errors))
print('Zero-patch and Rust/JS comment checks passed')
