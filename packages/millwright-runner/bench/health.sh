set -euo pipefail
url=$(node bench/quick-tunnel.mjs /tmp/tunnel-handoff/url.txt)
host=${url#https://}
healthy() {
  curl --max-time 8 -fsS "$@" "$url/api/health" | jq -e '.database == "ok" and .version == "11.4.0"' >/dev/null
}
for attempt in {1..12}; do
  if healthy; then exit 0; fi
  for ip in 104.16.230.132 104.16.231.132; do
    if healthy --resolve "$host:443:$ip"; then
      printf '%s %s\n' "$ip" "$host" | sudo tee -a /etc/hosts
      healthy
      exit 0
    fi
  done
  sleep 3
done
echo 'Grafana OSS 11.4.0 unreachable or unhealthy' >&2
exit 1
