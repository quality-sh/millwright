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
arms='A B C'
widths='16 32 64 128'
if [[ ${MW_JOINT_MATRIX:-0} == 1 ]]; then
  test -x "$MW_BIN/millwright-sched"
  test -s "$MW_BIN/joint.wasm"
  export MILLWRIGHT_SCHED="$MW_BIN/millwright-sched"
  widths='32 64 128'
elif [[ ${MW_SHOWDOWN:-0} == 1 ]]; then
  arms='A P B C'
  widths+=' 3'
fi
for W in $widths; do
  export MW_SUITE=scale
  if [[ ${MW_JOINT_MATRIX:-0} == 1 ]]; then
    export MW_SUITE=joint
    case "$W" in
      32) arms='C D J' ;;
      64) arms='D J C' ;;
      128) arms='J C D' ;;
    esac
    if [[ ${MW_DIAGNOSE:-0} == 1 ]]; then
      case "$W" in
        32) arms='S N M D J' ;;
        64) arms='D M J N S' ;;
        128) arms='J M S D N' ;;
      esac
    fi
  elif [[ $W == 3 ]]; then
    arms='A B C'
    export MW_SUITE=full
  fi
  for ARM in $arms; do
    if [[ ${MW_DIAGNOSE:-0} == 1 ]]; then
      export MW_SUITE=joint
      if [[ $ARM == S || $ARM == N ]]; then export MW_SUITE=single; fi
    fi
    export W ARM BENCH_CGROUP="/sys/fs/cgroup/mw-$GITHUB_RUN_ID-$W-$ARM" MW_RESULT="/tmp/mw-results/$W-$ARM.json"
    sudo mkdir "$BENCH_CGROUP"
    echo 8589934592 | sudo tee "$BENCH_CGROUP/memory.max"
    echo 0 | sudo tee "$BENCH_CGROUP/memory.swap.max"
    echo '400000 100000' | sudo tee "$BENCH_CGROUP/cpu.max"
    if [[ $MW_SUITE == joint ]]; then grep -q '^some .*total=' "$BENCH_CGROUP/cpu.pressure"; fi
    python3 "$here/measure.py"
    rm -f auth.json
    sudo rmdir "$BENCH_CGROUP"
  done
done
python3 - <<'PY'
import json, os
from pathlib import Path
rows = [json.loads(p.read_text()) for p in Path('/tmp/mw-results').glob('*.json')]
showdown = os.getenv('MW_SHOWDOWN') == '1'
expected = {(w,a) for w in [16,32,64,128] for a in ('APBC' if showdown else 'ABC')}
if os.getenv('MW_JOINT_MATRIX') == '1':
    arms = 'SNMDJ' if os.getenv('MW_DIAGNOSE') == '1' else 'CDJ'
    expected = {(w,a) for w in (32,64,128) for a in arms}
    for suite, size in [('joint',129),('single',128)]:
        selected = [r for r in rows if r['suite'] == suite]
        if not selected and suite == 'single' and 'S' not in arms: continue
        assert len({r['catalog_hash'] for r in selected}) == 1 and all(r['catalog_hash'] and r['catalog'] == size for r in selected)
    assert all(Path(f"/tmp/mw-results/{w}-J.json.joint").exists() for w in (32,64,128))
    assert all(any(r['arm'] == arm and r['body_peak'] > 0 for r in rows) for arm in arms), "No test body reached for at least one scheduler"
elif showdown:
    expected.update((3,a) for a in 'ABC')
assert {(r['W'],r['arm']) for r in rows} == expected
assert any(r["catalog"] for r in rows), "No arm reached test discovery"
for row in rows:
    if not row['valid']:
        print(f"::warning::{row['arm']} W={row['W']}: 0 valid tests/min")
PY
