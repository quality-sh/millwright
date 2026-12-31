set -euo pipefail
echo "::add-mask::${CF_BENCH_AUTH:?}"
export -n CF_BENCH_AUTH
export MW_BIN="$GITHUB_WORKSPACE/target/release" PATH="$RUNNER_TEMP/venv/bin:$PATH"
out=/tmp/mw-results
handoff=/tmp/tunnel-handoff
cell=${1:?}
export W="${cell%%-*}" ARM="${cell#*-}"
test "$(nproc)" = 4
test "$(cat "$handoff/url.txt")" = https://mw-bench.quality.sh
cp "$handoff"/{boot,images,sources,app-health} "$out/"
cat /proc/sys/kernel/random/boot_id > "$out/runner-boot"
test -s "$out/boot"
test "$(cat "$out/boot")" != "$(cat "$out/runner-boot")"
CF_BENCH_AUTH="$CF_BENCH_AUTH" bash packages/millwright-runner/bench/health.sh https://mw-bench.quality.sh 45 | tee "$out/runner-health"
echo "$GITHUB_SHA" > "$out/commit"
echo "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" > "$out/attempt"
if [[ ${MW_STOCK_DIAGNOSTIC:-0} == 1 ]]; then
  test "$cell" = 1-stock
else
  site=$(python3 -B bench/fullstack/fresh.py verify "$cell")
  body=$(mktemp "$RUNNER_TEMP/health.XXXXXXXX")
  trap 'rm -f "$body"' EXIT
  observed=$(curl -fsS --max-time 15 -H @- -o "$body" -w '%header{x-mw-site}' \
    "https://mw-bench.quality.sh/api/health?generation=$site" <<<"x-mw-bench-auth: $CF_BENCH_AUTH")
  test "$observed" = "$site"
  jq -e '.database=="ok" and .version=="12.4.0"' "$body" >/dev/null
  php=$(curl -fsS --max-time 15 -H @- -o "$body" -w '%header{x-mw-php}' \
    "https://mw-bench.quality.sh/cart/?generation=$site" <<<"x-mw-bench-auth: $CF_BENCH_AUTH")
  test "$php" = "$(jq -er .php "$out/$cell.ready")"
  grep -qi 'Your Store' "$body"
  rm -f "$body"
  trap - EXIT
  printf '%s\n' "$observed" "$php" > "$out/$cell.observed"
  if [[ ${MW_RESET_CHECK:-0} == 1 ]]; then
    exit 0
  fi
  export MW_SITE="$observed"
  install -m444 bench/fullstack/grafana-catalog.json "$out/catalog.json"
fi
echo '+cpu +memory' | sudo tee /sys/fs/cgroup/cgroup.subtree_control
integrity() {
  local path="$RUNNER_TEMP/web/grafana" sha="$GRAFANA_SHA"
  if [[ "$ARM" == chromedriver || "$ARM" == rust ]]; then
    path="$RUNNER_TEMP/selenium"
    sha="$SELENIUM_SHA"
  fi
  test "$(git -C "$path" rev-parse HEAD)" = "$sha"
  git -C "$path" diff --exit-code HEAD
  local changes
  changes=$(git -C "$path" status --porcelain)
  test -z "$changes"
  echo "$W $ARM $1 $sha clean" >> "$out/integrity"
}
export BENCH_CGROUP="/sys/fs/cgroup/mw-$GITHUB_RUN_ID-$cell" MW_RESULT="$out/$cell.json"
export TMPDIR="$RUNNER_TEMP/mw-$cell"
cleanup() {
  sudo tee "$BENCH_CGROUP/cgroup.kill" >/dev/null <<<1 || true
  rm -rf -- "$TMPDIR" "$RUNNER_TEMP/web/auth.json" "$RUNNER_TEMP/web/playwright/.auth"
  sudo rmdir "$BENCH_CGROUP"
}
integrity before
sudo mkdir "$BENCH_CGROUP"
trap cleanup EXIT
echo 8589934592 | sudo tee "$BENCH_CGROUP/memory.max"
echo 0 | sudo tee "$BENCH_CGROUP/memory.swap.max"
echo '400000 100000' | sudo tee "$BENCH_CGROUP/cpu.max"
mkdir -m700 "$TMPDIR"
CF_BENCH_AUTH="$CF_BENCH_AUTH" python3 -B bench/fullstack/measure_matrix.py
integrity after
