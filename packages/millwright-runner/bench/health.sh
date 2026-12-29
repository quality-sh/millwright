set -euo pipefail
url=$(node bench/quick-tunnel.mjs /tmp/tunnel-handoff/url.txt)
host=${url#https://}
if ! getent ahostsv4 "$host" >/dev/null; then
  ip=$(curl --max-time 10 -fsS "https://dns.google/resolve?name=$host&type=A" |
    jq -er '[.Answer[] | select(.type == 1) | .data][0]' |
    python3 -c 'import ipaddress,sys; a=ipaddress.IPv4Address(sys.stdin.read().strip()); assert a.is_global; print(a)')
  printf '%s %s\n' "$ip" "$host" | sudo tee -a /etc/hosts
fi
for attempt in {1..40}; do
  if curl --max-time 8 -fsS "$url/api/health" | jq -e '.database == "ok" and .version == "11.4.0"' >/dev/null; then
    exit 0
  fi
  sleep 3
done
echo 'Grafana OSS 11.4.0 unreachable or unhealthy' >&2
exit 1
