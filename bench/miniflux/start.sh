#!/usr/bin/env bash
set -euo pipefail

image="miniflux/miniflux:$MINIFLUX_VERSION"
docker pull "$image" &
pull=$!
docker network create reader-net
dbpass=$(openssl rand -hex 24)
docker run --cpuset-cpus 2,3 -d --name db --network reader-net -e POSTGRES_DB=reader \
  -e POSTGRES_PASSWORD="$dbpass" postgres:16.10-alpine
wait "$pull"
until docker exec db pg_isready -h 127.0.0.1 -U postgres -d reader; do
  (( SECONDS < 45 )) || exit 1
  sleep 0.5
done

export ADMIN_PASSWORD=$(openssl rand -hex 24)
nohup docker run --cpuset-cpus 2,3 --name reader --network reader-net -p 127.0.0.1:3000:8080 \
  -e DATABASE_URL="postgres://postgres:$dbpass@db/reader?sslmode=disable" \
  -e DATABASE_MAX_CONNS=64 -e RUN_MIGRATIONS=1 -e CREATE_ADMIN=1 \
  -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD "$image" </dev/null >/tmp/app-server.log 2>&1 &
echo $! >/tmp/app-server.pid
curl -fsS --retry 30 --retry-all-errors --retry-delay 1 http://127.0.0.1:3000/healthcheck || {
  tail /tmp/app-server.log
  exit 1
}
echo "HEALTH_PATH=healthcheck" >>"$GITHUB_ENV"
echo "Miniflux ready after ${SECONDS}s"
# Only disposable, non-admin accounts are used through the tunnel.
seq 1 128 | xargs -P 8 -n 1 bash -c '
  curl -fsS -u "admin:$ADMIN_PASSWORD" -H "Content-Type: application/json" \
    -d "{\"username\":\"reader$1\",\"password\":\"bench-$GITHUB_RUN_ID-$1\"}" \
    http://127.0.0.1:3000/v1/users >/dev/null
' seed
