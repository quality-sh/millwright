set -euo pipefail
for attempt in {1..5}; do
  nohup /tmp/cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:3000 </dev/null >/tmp/tunnel.log 2>&1 &
  tunnel=$!
  node bench/lexical-ready.mjs tunnel &
  ready=$!
  if wait -n -p finished "$tunnel" "$ready" && [[ "$finished" = "$ready" ]] && bash packages/millwright-runner/bench/health.sh; then
    exit 0
  fi
  tail -n 25 /tmp/tunnel.log
  kill "$ready" "$tunnel" 2>/dev/null || true
  wait "$tunnel" 2>/dev/null || true
done
exit 1
