#!/bin/sh
set -eu
# The PID separates concurrent browser roots. Chromium flushes at shutdown.
exec "$BENCH_CHROMIUM" "$@" \
  '--trace-startup=-*,devtools.timeline,v8,blink,toplevel,cc' \
  --trace-startup-format=json --trace-startup-duration=300 \
  --trace-startup-file="$BENCH_TRACE_DIR/chromium-$$.json"
