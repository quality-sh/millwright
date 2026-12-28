set -euo pipefail
test "$ROLE" = sut
unset GH_TOKEN
export VIRTUAL_ENV="$PWD/upstream/.venv"
export PATH="$VIRTUAL_ENV/bin:$PATH" PYTHONPATH="$PWD/upstream/lib:$HARNESS"
sudo mkdir /sys/fs/cgroup/app
echo '+cpu +memory' | sudo tee /sys/fs/cgroup/cgroup.subtree_control
initdb -D "$PWD/pg" -U runner -A trust
in_app() {
  bash -ec 'echo $$ | sudo tee /sys/fs/cgroup/app/cgroup.procs >/dev/null; exec "$@"' app "$@"
}
in_app postgres -D "$PWD/pg" -p 5433 -k "$PWD" -h 127.0.0.1 -c max_connections=200 \
  </dev/null >results/postgres.log 2>&1 &
for i in {1..60}; do
  if pg_isready -h 127.0.0.1 -p 5433 -d postgres; then break; fi
  sleep 1
done
createdb -h 127.0.0.1 -p 5433 -U runner galaxy
(cd upstream && in_app python "$HARNESS/app.py") </dev/null >results/app.log 2>&1 &
echo $! >results/server.pid
curl --retry 90 --retry-delay 2 --retry-connrefused -fsS http://127.0.0.1:8088/api/version

# A single encrypted WebSocket carries SSH local forwarding. The origin is
# never public; the only allowed key can forward to Galaxy and read counters.
sudo mkdir -p /run/sshd
cat > "$RUNNER_TEMP/sshd.conf" <<EOF
ListenAddress 127.0.0.1
Port 2222
HostKey $RUNNER_TEMP/id
PidFile $RUNNER_TEMP/sshd.pid
AuthorizedKeysFile $PWD/peer/id.pub
AuthenticationMethods publickey
UsePAM yes
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers runner
AllowTcpForwarding local
PermitOpen 127.0.0.1:8088
AllowStreamLocalForwarding no
AllowAgentForwarding no
PermitTTY no
ForceCommand /usr/bin/python3 -u $HARNESS/meter.py $PWD/results
EOF
touch results/sshd.log
sudo /usr/sbin/sshd -f "$RUNNER_TEMP/sshd.conf" -E "$PWD/results/sshd.log"
/tmp/cloudflared tunnel --no-autoupdate --url ssh://127.0.0.1:2222 </dev/null >results/tunnel.log 2>&1 &
echo $! >results/tunnel.pid
for i in {1..90}; do
  if grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' results/tunnel.log >handoff/url; then
    exit 0
  fi
  kill -0 "$(cat results/tunnel.pid)"
  sleep 1
done
exit 1
