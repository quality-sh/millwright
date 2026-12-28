set -euo pipefail
# Exchange only ephemeral public keys. No HTTP or WebDriver listener is public.
peer=browser-key
if [[ $ROLE == browser ]]; then peer=sut-endpoint; fi
until gh run download "$GITHUB_RUN_ID" -n "$peer-$W-$GITHUB_RUN_ATTEMPT" -D peer 2>/dev/null; do
  (( SECONDS < 3300 )) || exit 1
  sleep 15
done
key="$RUNNER_TEMP/key"
if [[ $ROLE == sut ]]; then
  sudo mkdir -p /run/sshd
  install -m 600 peer/key.pub "$HOME/moodle-authorized"
  # No shell, no arbitrary forwarding, no password authentication.
  sudo /usr/sbin/sshd -f /dev/null -h "$key" -p 2222 -E "$PWD/results/sshd.log" \
    -o UsePAM=yes -o ListenAddress=127.0.0.1 -o "AuthorizedKeysFile=$HOME/moodle-authorized" \
    -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no \
    -o AllowUsers=runner -o MaxSessions=0 -o PermitOpen=127.0.0.1:8080 \
    -o PermitListen=127.0.0.1:9444 -o PidFile=/run/moodle-sshd.pid
  nohup /tmp/cloudflared tunnel --no-autoupdate --url ssh://127.0.0.1:2222 \
    </dev/null >results/tunnel.log 2>&1 &
  for i in {1..60}; do
    if grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' results/tunnel.log > handoff/url; then
      cp results/boot-id handoff/
      exit 0
    fi
    sleep 1
  done
  exit 1
fi
host=$(head -1 peer/url)
[[ "$host" =~ ^https://[a-z0-9-]+\.trycloudflare\.com$ ]]
echo "moodle $(cat peer/key.pub)" > known_hosts
for i in {1..12}; do
  if ssh -fNT -i "$key" -o IdentitiesOnly=yes -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o HostKeyAlias=moodle -o UserKnownHostsFile="$PWD/known_hosts" \
    -o "ProxyCommand=/tmp/cloudflared access ssh --hostname ${host#https://}" \
    -o ConnectTimeout=15 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
    -L 127.0.0.1:8080:127.0.0.1:8080 -R 127.0.0.1:9444:127.0.0.1:9444 \
    runner@moodle 2>>results/tunnel.log; then
    curl -fsS -w '%{http_code}\n' http://127.0.0.1:8080/bench-host.txt -o results/remote-id | tee results/preflight
    cmp peer/boot-id results/remote-id
    ! cmp -s results/boot-id results/remote-id || exit 1
    exit 0
  fi
  sleep 5
done
exit 1
