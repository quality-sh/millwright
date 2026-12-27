#!/bin/sh
set -eu
# The PID separates concurrent browser roots. Chromium flushes at shutdown.
exec "$BENCH_CHROMIUM" "$@" \
  '--trace-startup=-*,devtools.timeline,v8,v8.compile,disabled-by-default-v8.compile,v8.gc,blink,toplevel,cc,mojom,viz,devtools' \
  --trace-startup-format=json --trace-startup-duration=300 \
  --trace-startup-file="$BENCH_TRACE_DIR/chromium-$$.json"
