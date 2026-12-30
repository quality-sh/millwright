import { execFileSync } from 'node:child_process';
const bins = ['millwright-sched'];
if (process.platform !== 'win32') bins.push('mw-cdp-shim', 'mw-asset-proxy', 'mw-daemon');
execFileSync('cargo', ['build', '--locked', '--release', ...bins.flatMap(name => ['--bin', name]), ...process.argv.slice(2)], { stdio: 'inherit' });
