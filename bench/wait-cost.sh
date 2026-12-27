set -euo pipefail
mkdir -p results
export CHROME_BIN=$(find "$HOME/.cache/ms-playwright" -type f -name chrome-headless-shell | head -1)
test -x "$CHROME_BIN"
if [[ $APP == extended ]]; then export SPA_TIMEOUT=90000 SPA_EXPECT=20000; fi
if [[ $APP == park ]]; then
  taskset -c 2,3 node bench/hold.cjs &
  arms=(stock fresh packed quiet)
  if [[ $PARALLEL == 128 ]]; then arms+=(tiles); fi
  kinds=(network expect click)
else
  arms=(packed quiet fresh)
  kinds=(suite)
  if [[ $APP != miniflux ]]; then
    SPA_PORT=3017 taskset -c 2,3 node bench/spa-wait/spa-server.mjs >results/server.log 2>&1 &
    curl --retry 6 --retry-connrefused -fsS "$SPA_BASE_URL/login" >/dev/null
  fi
fi
for ARM in "${arms[@]}"; do
 for KIND in "${kinds[@]}"; do
  export ARM KIND QUIET=0 CHECK_PACK=0 MILLWRIGHT_WAVE0_PACE=1
  export OUT="$PWD/results/$APP-$PARALLEL-$ARM-$KIND"
  export BENCH_STEPS="$OUT.steps" PLAYWRIGHT_JSON_OUTPUT_FILE="$OUT.json"
  if [[ $ARM == quiet ]]; then export QUIET=1; fi
  bash bench/highw-group.sh "$ARM-$KIND"
  args=(env NODE_OPTIONS="--require=$PWD/bench/meter.cjs" node)
  if [[ $APP == park ]]; then
    args+=(bench/park.cjs)
  else
    config=bench/spa-wait/playwright.config.mjs
    origin=passthrough
    if [[ $APP == miniflux ]]; then config=bench/miniflux/playwright.config.mjs; origin=rewrite; fi
    args+=(packages/millwright/bin/millwright.mjs --no-config --worker-isolation=virtual --lazy-paint --asset-cache)
    if [[ $ARM != fresh ]]; then
      args+=(--pack-renderers --renderer-limit=4 --pack-origin-mode="$origin")
      export CHECK_PACK=1
    fi
    args+=(test -c "$config" --workers="$PARALLEL")
  fi
  taskset -c 2,3 python3 bench/highw.py "$OUT.resources" "/sys/fs/cgroup/highw-$ARM-$KIND" "${args[@]}" >"$OUT.log" 2>&1 || tail -12 "$OUT.log"
  cat "$OUT.resources"
 done
done
