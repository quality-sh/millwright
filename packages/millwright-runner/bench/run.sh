set -euo pipefail
here=$(realpath "$(dirname "$0")")
export MW_BIN="$GITHUB_WORKSPACE/target/release"
export MW_REAL_CHROME="$HOME/.cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell"
export NODE_PATH="$RUNNER_TEMP/grafana/node_modules"
: "${CF_BENCH_AUTH:?}"
echo "::add-mask::$CF_BENCH_AUTH"
TARGET_URL=$(< /tmp/tunnel-handoff/url.txt)
[[ "$TARGET_URL" == https://mw-bench.quality.sh ]]
export TARGET_URL
bash "$here/health.sh" "$TARGET_URL" 45
export ADMIN_PASSWORD=$(openssl pkeyutl -decrypt -inkey "$RUNNER_TEMP/bench.key" -pkeyopt rsa_padding_mode:oaep -in /tmp/tunnel-handoff/session.enc)
echo "::add-mask::$ADMIN_PASSWORD"
test -n "$ADMIN_PASSWORD"
test "$(nproc)" = 4
test -s /tmp/tunnel-handoff/boot
test "$(cat /proc/sys/kernel/random/boot_id)" != "$(cat /tmp/tunnel-handoff/boot)"
test "$("$MW_REAL_CHROME" --version | awk '{print $NF}')" = 151.0.7922.34
export MW_ASSET_MANIFEST=/tmp/tunnel-handoff/build.sha256
mkdir -p /tmp/mw-results
echo "$GITHUB_SHA" > /tmp/mw-results/commit
test -x "$MW_BIN/mw-cdp-shim"
test -x "$MW_BIN/mw-asset-proxy"
cp /tmp/tunnel-handoff/{boot,image.txt} /tmp/mw-results/
cat /proc/sys/kernel/random/boot_id > /tmp/mw-results/bench-boot
cd "$RUNNER_TEMP/grafana"
cat > playwright.config.cjs <<'JS'
module.exports = {fullyParallel:true,timeout:90000,testDir:'e2e/plugin-e2e/plugin-e2e-api-tests/as-admin-user',
  use:{baseURL:process.env.TARGET_URL,extraHTTPHeaders: { 'x-mw-bench-auth': process.env.CF_BENCH_AUTH },
    storageState:'auth.json',provisioningRootDir:require('node:path').resolve('conf/provisioning')}};
JS
echo '+cpu +memory' | sudo tee /sys/fs/cgroup/cgroup.subtree_control
test -x "$MW_BIN/millwright-sched"
test -s "$MW_BIN/joint.wasm"
export MILLWRIGHT_SCHED="$MW_BIN/millwright-sched" MW_SUITE=joint
for W in 32 64 128; do
  case "$W" in
    32) arms='D F J H' ;;
    64) arms='H J F D' ;;
    128) arms='J D H F' ;;
  esac
  for ARM in $arms; do
    export W ARM BENCH_CGROUP="/sys/fs/cgroup/mw-$GITHUB_RUN_ID-$W-$ARM" MW_RESULT="/tmp/mw-results/$W-$ARM.json"
    sudo mkdir "$BENCH_CGROUP"
    echo 8589934592 | sudo tee "$BENCH_CGROUP/memory.max"
    echo 0 | sudo tee "$BENCH_CGROUP/memory.swap.max"
    echo '400000 100000' | sudo tee "$BENCH_CGROUP/cpu.max"
    grep -q '^some .*total=' "$BENCH_CGROUP/cpu.pressure"
    python3 "$here/measure.py"
    rm -f auth.json
    sudo rmdir "$BENCH_CGROUP"
  done
done
python3 - <<'PY'
import json
from pathlib import Path
rows = [json.loads(p.read_text()) for p in Path('/tmp/mw-results').glob('*.json')]
expected = {(w,a) for w in (32,64,128) for a in 'DJFH'}
assert len({r['catalog_hash'] for r in rows}) == 1 and all(r['catalog_hash'] and r['catalog'] == 129 for r in rows)
for w, arm in expected:
    if arm != 'D':
        trace = json.loads(Path(f"/tmp/mw-results/{w}-{arm}.json.joint").read_text())
        assert trace['arm'] == arm and trace['done'] == 129
        assert trace['initial'] == (8 if arm == 'J' else 4)
assert {(r['W'],r['arm']) for r in rows} == expected
assert all(r['body_peak'] > 0 for r in rows), "No test body reached"
for row in rows:
    if not row['valid']:
        print(f"::warning::{row['arm']} W={row['W']}: 0 valid tests/min")
PY
