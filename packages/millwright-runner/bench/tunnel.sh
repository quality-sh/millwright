set -euo pipefail
: "${TUNNEL_TOKEN:?}" "${CF_BENCH_AUTH:?}"
echo "::add-mask::$CF_BENCH_AUTH"
export -n TUNNEL_TOKEN CF_BENCH_AUTH
unset GH_TOKEN
curl -fsSL https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64 -o /tmp/cloudflared
echo '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2  /tmp/cloudflared' | sha256sum -c -
chmod +x /tmp/cloudflared
export TUNNEL_TOKEN
nohup /tmp/cloudflared tunnel --no-autoupdate run </dev/null >/tmp/tunnel.log 2>&1 &
echo "$!" > /tmp/tunnel.pid
unset TUNNEL_TOKEN
export CF_BENCH_AUTH
TARGET_URL=https://mw-bench.quality.sh
bash "$(dirname "$0")/health.sh" "$TARGET_URL" 45
printf '%s\n' "$TARGET_URL" > /tmp/tunnel-handoff/url.txt
