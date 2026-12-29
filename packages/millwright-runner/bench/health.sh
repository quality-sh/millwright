set -euo pipefail
url=$(node bench/quick-tunnel.mjs /tmp/tunnel-handoff/url.txt)
for attempt in {1..40}; do
  if curl --max-time 8 -fsS "$url/api/health" | jq -e '.database == "ok" and .version == "11.4.0"' >/dev/null; then
    exit 0
  fi
  sleep 3
done
echo 'Grafana OSS 11.4.0 unreachable or unhealthy' >&2
exit 1
