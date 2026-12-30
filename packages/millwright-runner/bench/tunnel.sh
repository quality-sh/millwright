set -euo pipefail
here=$(realpath "$(dirname "$0")")
openssl req -newkey rsa:2048 -nodes -x509 -days 1 -subj /CN=grafana.test -addext 'subjectAltName=DNS:grafana.test' -keyout /tmp/site.key -out /tmp/tunnel-handoff/site.crt 2>/dev/null
nohup node "$here/transport.cjs" </dev/null >/tmp/transport.log 2>&1 &
transport=$!
curl -fsSL https://github.com/ekzhang/bore/releases/download/v0.6.0/bore-v0.6.0-x86_64-unknown-linux-musl.tar.gz -o /tmp/bore.tar.gz
echo 'e484d1e3acba77169b773f31a5bfb34192d4b660f44a094a658a2522cd2270f7  /tmp/bore.tar.gz' | sha256sum -c -
tar xzf /tmp/bore.tar.gz -C /tmp
for attempt in {1..5}; do
  nohup /tmp/bore local 3443 --to bore.pub </dev/null >/tmp/tunnel.log 2>&1 &
  relay=$!
  for n in {1..15}; do
    kill -0 "$transport" || { cat /tmp/transport.log; exit 1; }
    if grep 'listening at' /tmp/tunnel.log | grep -Eo 'bore\.pub:[0-9]+' | cut -d: -f2 | grep -vx 7835 > /tmp/tunnel-handoff/port; then exit 0; fi
    if ! kill -0 "$relay" 2>/dev/null; then break; fi
    sleep 1
  done
  cat /tmp/tunnel.log
  kill "$relay" 2>/dev/null || true
  sleep "$((attempt * 3))"
done
exit 1
