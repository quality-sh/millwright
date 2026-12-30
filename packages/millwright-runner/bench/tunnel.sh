set -euo pipefail
curl -fsSL https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64 -o /tmp/cloudflared
echo '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2  /tmp/cloudflared' | sha256sum -c -
chmod +x /tmp/cloudflared
for attempt in {1..3}; do
  log="/tmp/tunnel-$attempt.log"
  nohup /tmp/cloudflared tunnel --no-autoupdate --url http://127.0.0.1:3000 </dev/null >"$log" 2>&1 &
  relay=$!
  for n in {1..30}; do
    if ! kill -0 "$relay" 2>/dev/null; then break; fi
    if grep -Eo 'https://[a-z0-9.-]+\.trycloudflare\.com' "$log" > /tmp/candidate.txt; then
      TARGET_URL=$(node "$GITHUB_WORKSPACE/bench/quick-tunnel.mjs" /tmp/candidate.txt)
      sleep 20
      if bash "$GITHUB_WORKSPACE/packages/millwright-runner/bench/health.sh" "$TARGET_URL" 45; then
        printf '%s\n' "$TARGET_URL" > /tmp/tunnel-handoff/url.txt
        exit 0
      fi
      break
    fi
    sleep 1
  done
  cat "$log"
  kill "$relay" 2>/dev/null || true
  wait "$relay" || true
done
exit 1
