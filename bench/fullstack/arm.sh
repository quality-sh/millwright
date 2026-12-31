set -euo pipefail
echo $$ | sudo tee "$BENCH_CGROUP/cgroup.procs" >/dev/null
grep -Fxq "0::${BENCH_CGROUP#/sys/fs/cgroup}" /proc/self/cgroup
here="$GITHUB_WORKSPACE/bench/fullstack"
ulimit -n 16384
python3 "$here/relay.py" &
unset CF_BENCH_AUTH
curl -fsS --retry 8 --retry-connrefused --retry-delay 1 "$RELAY/api/health" | jq -e '.database=="ok" and .version=="12.4.0"'
if [[ "$ARM" == chromedriver || "$ARM" == rust ]]; then
  cd "$RUNNER_TEMP/selenium"
  export BASE_URL="$RELAY/cart/index.php?route=common/home" PYTHONPATH="$here"
  export CHROME_BIN="$MW_REAL_CHROME"
  export SE_CHROMEDRIVER="$RUNNER_TEMP/chromedriver-linux64/chromedriver"
  if [[ "$ARM" == rust ]]; then export SE_CHROMEDRIVER="$here/driver"; fi
  curl -fsS "$BASE_URL" | grep -i 'Your Store' >/dev/null
  exec python3 -B "$here/selenium_matrix.py"
fi
cd "$RUNNER_TEMP/web"
export NODE_PATH="$PWD/node_modules" MW_SUT_ORIGIN="$RELAY" MW_ROOTS=1 MW_RENDERER_LIMIT=8 MW_REQUIRE_CBOR=1
export MW_ASSET_MANIFEST=/tmp/tunnel-handoff/build.sha256
trap 'rm -f auth.json playwright/.auth/grafanaAPICredentials.json' EXIT
GRAFANA_ADMIN_PASSWORD=$(openssl pkeyutl -decrypt -inkey "$RUNNER_TEMP/bench.key" -pkeyopt rsa_padding_mode:oaep \
  -in /tmp/tunnel-handoff/session.enc)
echo "::add-mask::$GRAFANA_ADMIN_PASSWORD"
printf %s "$GRAFANA_ADMIN_PASSWORD" | node "$here/login.cjs"
export GRAFANA_ADMIN_PASSWORD
args=(node_modules/@playwright/test/cli.js test)
if [[ "$ARM" != stock ]]; then
  export DEBUG=pw:browser
  args=("$GITHUB_WORKSPACE/packages/millwright/bin/millwright.mjs" test)
  if [[ "$ARM" == packed ]]; then args+=(--pack-renderers); fi
fi
redact() {
  python3 -u -c '
import os, sys, re
secret = os.environb.get(b"GRAFANA_ADMIN_PASSWORD")
for line in sys.stdin.buffer:
    if b"pw:browser" in line and not re.search(rb"mw-cdp-shim:|<process did exit|<kill>|<gracefully close|FATAL:|Received signal|Check failed|panicked at", line):
        continue
    sys.stdout.buffer.write(line.replace(secret, b"***") if secret else line)
'
}
node "${args[@]}" --workers="$W" --retries=0 --reporter="$here/reporter.cjs" 2> >(redact | tee "$MW_RESULT.stderr" >&2)
