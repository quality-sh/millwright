#!/usr/bin/env bash
set -euo pipefail

export OUT_DIR="$PWD/bench/results/paired"
mkdir -p "$OUT_DIR"
cp /tmp/versions/refs "$OUT_DIR/"
checkout_path() {
  local sha
  sha=$(awk -v ref="$1" '$1 == ref { print $2 }' /tmp/versions/refs)
  test -n "$sha"
  echo "/tmp/versions/$sha"
}
BENCH_CONTROL_ROOT=$(checkout_path "$CONTROL_REF")
BENCH_CANDIDATE_ROOT=$(checkout_path "$CANDIDATE_REF")
export BENCH_CONTROL_ROOT BENCH_CANDIDATE_ROOT
export CHROME_BIN="$HOME/.cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell"
test -x "$CHROME_BIN"
if [[ "$TARGET_APP" == lexical ]]; then
  export PORT=4000 STATIC_DIR=/tmp/target-app/packages/lexical-playground/build
else
  export PORT=3000 STATIC_DIR=/tmp/target-app/examples/react/dist
fi
export TARGET_URL="http://127.0.0.1:$PORT"

app=/sys/fs/cgroup/mw-app
export BENCH_CGROUP=/sys/fs/cgroup/mw-bench
echo '+cpu +cpuset +memory' | sudo tee /sys/fs/cgroup/cgroup.subtree_control
sudo mkdir "$app" "$BENCH_CGROUP"
echo 2-3 | sudo tee "$app/cpuset.cpus"
echo 0-1 | sudo tee "$BENCH_CGROUP/cpuset.cpus"
echo 0 | sudo tee "$app/cpuset.mems" "$BENCH_CGROUP/cpuset.mems"
echo '200000 100000' | sudo tee "$BENCH_CGROUP/cpu.max"
echo 8589934592 | sudo tee "$BENCH_CGROUP/memory.max"
echo 0 | sudo tee "$BENCH_CGROUP/memory.swap.max"

taskset -c 2,3 node bench/static-host.mjs > "$OUT_DIR/origin.log" 2>&1 &
pid=$!
trap 'kill "$pid" || true; wait "$pid" || true' EXIT
echo "$pid" | sudo tee "$app/cgroup.procs"
curl --retry 8 --retry-connrefused -fsS "$TARGET_URL/__mw_health"
grep -qx "$pid" "$app/cgroup.procs"
echo "$$" | sudo tee "$BENCH_CGROUP/cgroup.procs"
taskset -pc 0,1 "$$"
export BENCH_PROBE=true BENCH_SKIP_PSS=true BENCH_PROTOCOL_SWEEP=true
node bench/oss-concurrency-bench.mjs --tunnel-mode local --no-profile 2>&1 | tee "$OUT_DIR/driver.log"
