#!/usr/bin/env bash
set -euo pipefail

# The public tunnel and artifacts must never carry a reusable admin password.
password=$(openssl rand -hex 32)
echo "::add-mask::$password"
mkdir -p /tmp/tunnel-handoff
printf %s "$password" | openssl pkeyutl -encrypt -pubin -inkey /tmp/bench.pub \
  -pkeyopt rsa_padding_mode:oaep -out /tmp/tunnel-handoff/session.enc

seed=$(mktemp -d)
mkdir -p "$seed"/{datasources,dashboards,samples}
cat > "$seed/datasources/testdata.yaml" <<'EOF'
apiVersion: 1
datasources:
  - name: TestData
    uid: mw-testdata
    type: testdata
    access: proxy
    isDefault: true
EOF
cat > "$seed/dashboards/sample.yaml" <<'EOF'
apiVersion: 1
providers:
  - name: Samples
    type: file
    options:
      path: /etc/grafana/provisioning/samples
EOF
for hours in 1 6; do
  cat > "$seed/samples/walk-$hours.json" <<EOF
{
  "uid": "walk-$hours", "title": "Walk $hours hours", "schemaVersion": 39,
  "time": {"from": "now-${hours}h", "to": "now"},
  "panels": [{
    "id": 1, "type": "timeseries", "title": "Sample walk $hours",
    "gridPos": {"x": 0, "y": 0, "w": 16, "h": 10},
    "datasource": {"type": "testdata", "uid": "mw-testdata"},
    "targets": [{"refId": "A", "scenarioId": "random_walk",
                 "datasource": {"type": "testdata", "uid": "mw-testdata"}}]
  }]
}
EOF
done
chmod -R a+rX "$seed"
docker run -d --rm --name grafana -p 127.0.0.1:3000:3000 \
  -v "$seed:/etc/grafana/provisioning:ro" \
  -e GF_SECURITY_ADMIN_PASSWORD="$password" -e GF_AUTH_ANONYMOUS_ENABLED=false \
  -e GF_DATABASE_WAL=true -e GF_DATABASE_QUERY_RETRIES=20 -e GF_DATABASE_TRANSACTION_RETRIES=20 \
  -e GF_QUOTA_ENABLED=false -e GF_LIVE_MAX_CONNECTIONS=512 \
  -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
  -e GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES=false -e GF_NEWS_NEWS_FEED_ENABLED=false \
  "$GRAFANA_IMAGE"
docker inspect -f '{{.State.Pid}}' grafana > /tmp/app-server.pid
docker image inspect -f '{{index .RepoDigests 0}}' "$GRAFANA_IMAGE" > /tmp/tunnel-handoff/image.txt
curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -u "admin:$password" \
  http://127.0.0.1:3000/api/dashboards/uid/walk-6 >/dev/null || { docker logs grafana; exit 1; }
