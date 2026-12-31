set -euo pipefail
echo "::add-mask::${CF_BENCH_AUTH:?}"
export -n CF_BENCH_AUTH
export MW_BIN="$GITHUB_WORKSPACE/target/release" PATH="$RUNNER_TEMP/venv/bin:$PATH"
out=/tmp/mw-results
handoff=/tmp/tunnel-handoff
test "$(nproc)" = 4
test "$(cat "$handoff/url.txt")" = https://mw-bench.quality.sh
cp "$handoff"/{boot,images,sources,app-health} "$out/"
cat /proc/sys/kernel/random/boot_id > "$out/runner-boot"
test -s "$out/boot"
test "$(cat "$out/boot")" != "$(cat "$out/runner-boot")"
CF_BENCH_AUTH="$CF_BENCH_AUTH" bash packages/millwright-runner/bench/health.sh https://mw-bench.quality.sh 45 | tee "$out/runner-health"
echo "$GITHUB_SHA" > "$out/commit"
if [[ ${MW_STOCK_DIAGNOSTIC:-0} != 1 ]]; then
  (
    cd "$RUNNER_TEMP/web"
    MW_RESULT="$out/reference" node node_modules/@playwright/test/cli.js test --list --retries=0 \
      --reporter="$GITHUB_WORKSPACE/bench/fullstack/reporter.cjs"
  )
  jq -es 'select(all(.[]; .fatal != true)) | [.[] | .catalog // empty] |
    select(length == 1) | .[0] | select(type == "array" and length == 87 and all(.[]; type == "string"))' \
    "$out/reference.events" > "$out/catalog.json"
  chmod 444 "$out/catalog.json"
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
schedule=$(python3 -B bench/fullstack/score.py --schedule)
if [[ ${MW_STOCK_DIAGNOSTIC:-0} == 1 ]]; then schedule='1 stock'; fi
while read -r -u 9 -a row; do
  W=${row[0]}
  for ARM in "${row[@]:1}"; do
    export W ARM BENCH_CGROUP="/sys/fs/cgroup/mw-$GITHUB_RUN_ID-$W-$ARM" MW_RESULT="$out/$W-$ARM.json"
    integrity before
    sudo mkdir "$BENCH_CGROUP"
    echo 8589934592 | sudo tee "$BENCH_CGROUP/memory.max"
    echo 0 | sudo tee "$BENCH_CGROUP/memory.swap.max"
    echo '400000 100000' | sudo tee "$BENCH_CGROUP/cpu.max"
    CF_BENCH_AUTH="$CF_BENCH_AUTH" python3 -B bench/fullstack/measure_matrix.py
    integrity after
    sudo rmdir "$BENCH_CGROUP"
    rm -rf "$RUNNER_TEMP/web/auth.json" "$RUNNER_TEMP/web/playwright/.auth"
  done
done 9<<<"$schedule"
