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
  use:{...(process.env.MW_DEADLINES === 'stock' ? {actionTimeout:0,navigationTimeout:0} : {}),
    baseURL:process.env.TARGET_URL,extraHTTPHeaders: { 'x-mw-bench-auth': process.env.CF_BENCH_AUTH },
    storageState:'auth.json',provisioningRootDir:require('node:path').resolve('conf/provisioning')}};
JS
echo '+cpu +memory' | sudo tee /sys/fs/cgroup/cgroup.subtree_control
measure() {
  export W ARM BENCH_CGROUP="/sys/fs/cgroup/mw-$GITHUB_RUN_ID-$1" MW_RESULT="/tmp/mw-results/$1.json"
  sudo mkdir "$BENCH_CGROUP"
  echo 8589934592 | sudo tee "$BENCH_CGROUP/memory.max"
  echo 0 | sudo tee "$BENCH_CGROUP/memory.swap.max"
  echo '400000 100000' | sudo tee "$BENCH_CGROUP/cpu.max"
  python3 "$here/measure.py"
  rm -f auth.json
  sudo rmdir "$BENCH_CGROUP"
}
if [[ ${MW_SHADOW:-0} == 1 ]]; then
  export MW_SUITE=scale MW_DEADLINES
  for W in 32 64 128; do
    for ARM in B C; do
      order='default stock'
      if [[ $ARM == C ]]; then order='stock default'; fi
      for MW_DEADLINES in $order; do
        measure "$W-$ARM-$MW_DEADLINES"
      done
    done
  done
  export MW_SUITE=waves MW_DEADLINES=stock ARM=C
  for W in 8 32 64 128; do
    measure "$W-$ARM-waves"
  done
  exit 0
fi
arms='A B C'
widths='16 32 64 128'
if [[ ${MW_SHOWDOWN:-0} == 1 ]]; then
  arms='A P B C'
  widths+=' 3'
fi
for W in $widths; do
  export MW_SUITE=scale
  if [[ $W == 3 ]]; then
    arms='A B C'
    export MW_SUITE=full
  fi
  for ARM in $arms; do
    measure "$W-$ARM"
  done
done
python3 - <<'PY'
import json, os
from pathlib import Path
rows = [json.loads(p.read_text()) for p in Path('/tmp/mw-results').glob('*.json')]
showdown = os.getenv('MW_SHOWDOWN') == '1'
expected = {(w,a) for w in [16,32,64,128] for a in ('APBC' if showdown else 'ABC')}
if showdown:
    expected.update((3,a) for a in 'ABC')
assert {(r['W'],r['arm']) for r in rows} == expected
assert any(r["catalog"] for r in rows), "No arm reached test discovery"
for row in rows:
    if not row['valid']:
        print(f"::warning::{row['arm']} W={row['W']}: 0 valid tests/min")
PY
