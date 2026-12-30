#!/bin/bash
set -euo pipefail
here=$(realpath "$(dirname "$0")")
export MW_BIN="$GITHUB_WORKSPACE/target/release"
export MW_REAL_CHROME="$HOME/.cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell"
export NODE_PATH="$RUNNER_TEMP/grafana/node_modules"
export TARGET_URL=$(node bench/quick-tunnel.mjs /tmp/tunnel-handoff/url.txt)
export ADMIN_PASSWORD=$(openssl pkeyutl -decrypt -inkey "$RUNNER_TEMP/bench.key" -pkeyopt rsa_padding_mode:oaep -in /tmp/tunnel-handoff/session.enc)
echo "::add-mask::$ADMIN_PASSWORD"
test -n "$ADMIN_PASSWORD"
test "$(nproc)" = 4
test "$(cat /proc/sys/kernel/random/boot_id)" != "$(cat /tmp/tunnel-handoff/boot)"
test "$("$MW_REAL_CHROME" --version | awk '{print $NF}')" = 151.0.7922.34
export MW_ASSET_MANIFEST=/tmp/tunnel-handoff/build.sha256
mkdir -p /tmp/mw-results
cp /tmp/tunnel-handoff/{boot,image.txt} /tmp/mw-results/
cat /proc/sys/kernel/random/boot_id > /tmp/mw-results/bench-boot
cd "$RUNNER_TEMP/grafana"
cat > playwright.config.cjs <<'JS'
module.exports = {fullyParallel:true,timeout:90000,testDir:'e2e/plugin-e2e/plugin-e2e-api-tests/as-admin-user',
  use:{baseURL:process.env.TARGET_URL,storageState:'auth.json',provisioningRootDir:require('node:path').resolve('conf/provisioning')}};
JS
echo '+cpu +memory' | sudo tee /sys/fs/cgroup/cgroup.subtree_control
for W in 16 32 64 128; do
  for ARM in stock engine; do
    export W ARM BENCH_CGROUP="/sys/fs/cgroup/mw-$GITHUB_RUN_ID-$W-$ARM" MW_RESULT="/tmp/mw-results/$W-$ARM.json"
    sudo mkdir "$BENCH_CGROUP"
    echo 8589934592 | sudo tee "$BENCH_CGROUP/memory.max"
    echo 0 | sudo tee "$BENCH_CGROUP/memory.swap.max"
    echo '400000 100000' | sudo tee "$BENCH_CGROUP/cpu.max"
    start=$(date +%s%3N)
    rc=0
    timeout -k 10 240 bash -ec 'echo $$ | sudo tee "$BENCH_CGROUP/cgroup.procs"; exec node "$1/arm.cjs"' bench "$here" || rc=$?
    echo 1 | sudo tee "$BENCH_CGROUP/cgroup.kill"
    export rc elapsed=$(( $(date +%s%3N) - start ))
    node <<'JS'
const fs=require('node:fs');
const {MW_RESULT:file,BENCH_CGROUP:cg,W,ARM,rc,elapsed}=process.env;
const read=p=>fs.readFileSync(p,'utf8');
const result=fs.existsSync(file)?JSON.parse(read(file)):{};
const oom_kill=Number(read(cg+'/memory.events').match(/^oom_kill (\d+)$/m)[1]);
const valid=+rc===0 && !oom_kill && result.peakOverlap===+W && result.passed===+W && result.status==='passed';
const row={W:+W,arm:ARM,chromium:'151.0.7922.34',playwright:'1.62.1',...result,elapsed_ms:+elapsed,memory_peak:+read(cg+'/memory.peak'),oom_kill,exit:+rc,valid,tests_min:valid?60000*W/elapsed:0,stats:fs.existsSync(file+'.stats')?JSON.parse(read(file+'.stats')):null};
console.log(row);fs.writeFileSync(file,JSON.stringify(row));
if (!valid) console.log(`::warning::${ARM} W=${W}: invalid run, 0 valid tests/min (overlap=${result.peakOverlap ?? 'unknown'}, oom_kill=${oom_kill})`);
JS
  done
done
node <<'JS'
const fs=require('node:fs');
const rows=fs.readdirSync('/tmp/mw-results').filter(f=>f.endsWith('.json')).map(f=>JSON.parse(fs.readFileSync('/tmp/mw-results/'+f)));
if (rows.length!==8 || rows.some(r=>!r.valid && !r.oom_kill)) process.exitCode=1;
JS
