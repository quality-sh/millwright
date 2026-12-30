set -euo pipefail
TARGET_URL=$1
deadline=$((SECONDS + $2))
for n in {1..30}; do
  remaining=$((deadline - SECONDS))
  if ((remaining <= 0)); then break; fi
  if timeout "$remaining" curl -fsS --max-time 15 "${TARGET_URL}/api/health" >/dev/null; then exit 0; fi
  if ((n == 4)) && ! getent ahostsv4 "${TARGET_URL#https://}" >/dev/null; then
    host=${TARGET_URL#https://}
    dig +time=2 +tries=1 "$host" A || true
    for dns in 1.1.1.1 8.8.8.8; do
      if dig +time=2 +tries=1 "@$dns" "$host" A +short | grep -Eq '^[0-9]+\.'; then
        sudo mkdir -p /etc/systemd/resolved.conf.d
        printf '[Resolve]\nDNS=%s\nDomains=~trycloudflare.com\n' "$dns" | sudo tee /etc/systemd/resolved.conf.d/mw.conf
        sudo systemctl restart systemd-resolved
        break
      fi
    done
    curl -fsS --max-time 3 "https://dns.google/resolve?name=$host&type=A" || true
  fi
  sleep 2
done
exit 1
