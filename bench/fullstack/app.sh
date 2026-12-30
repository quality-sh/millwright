set -euo pipefail
handoff=/tmp/tunnel-handoff
mkdir -p "$handoff"
cat /proc/sys/kernel/random/boot_id > "$handoff/boot"
password=$(openssl rand -hex 32)
echo "::add-mask::$password"
printf %s "$password" | openssl pkeyutl -encrypt -pubin -inkey /tmp/key/bench.pub \
  -pkeyopt rsa_padding_mode:oaep -out "$handoff/session.enc"
sudo apt-get update -qq
sudo apt-get install -y nginx php8.3-{cli,mysql,curl,gd,mbstring,xml,zip}
sudo systemctl stop nginx
docker run -d --name maria -p 127.0.0.1:53306:3306 -e MARIADB_DATABASE=cart \
  -e MARIADB_ROOT_PASSWORD="$password" "$MARIA_IMAGE"
cd "$RUNNER_TEMP"
git clone --depth=1 --branch v12.4.0 --filter=blob:none --sparse https://github.com/grafana/grafana grafana
git -C grafana sparse-checkout set devenv/dev-dashboards
test "$(git -C grafana rev-parse HEAD)" = "$GRAFANA_SHA"
mkdir -p seed/{datasources,dashboards}
cp grafana/devenv/dashboards.yaml seed/dashboards/
cp grafana/devenv/datasources.yaml seed/datasources/
docker run -d --name grafana -p 127.0.0.1:3100:3000 \
  -v "$PWD/seed:/etc/grafana/provisioning:ro" -v "$PWD/grafana/devenv:/usr/share/grafana/devenv:ro" \
  -e GF_SECURITY_ADMIN_PASSWORD="$password" -e GF_DATABASE_WAL=true \
  -e GF_DATABASE_QUERY_RETRIES=20 -e GF_DATABASE_TRANSACTION_RETRIES=20 \
  -e GF_SERVER_ROOT_URL="$RELAY/" -e GF_LIVE_MAX_CONNECTIONS=512 \
  -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
  -e GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES=false -e GF_PLUGINS_PREINSTALL_DISABLED=true "$GRAFANA_IMAGE"
docker image inspect -f '{{index .RepoDigests 0}}' "$GRAFANA_IMAGE" "$MARIA_IMAGE" > "$handoff/images"
docker exec grafana sh -c 'cd /usr/share/grafana && sha256sum public/build/*.js' > "$handoff/build.sha256"
git clone --depth=1 --branch 3.0.4.1 https://github.com/opencart/opencart cart-src
test "$(git -C cart-src rev-parse HEAD)" = "$CART_SHA"
mkdir shop
cp -a cart-src/upload shop/cart
for _ in {1..60}; do
  if docker exec maria healthcheck.sh --connect --innodb_initialized; then break; fi
  sleep 1
done
php8.3 shop/cart/install/cli_install.php install --username admin --email admin@example.org --password "$password" \
  --http_server "$RELAY/cart/" --db_driver mysqli --db_hostname 127.0.0.1 --db_port 53306 \
  --db_username root --db_password "$password" --db_database cart --db_prefix oc_ > /dev/null
test -s shop/cart/config.php
mv shop/cart/install cart-installer
PHP_CLI_SERVER_WORKERS=16 nohup php8.3 -S 127.0.0.1:3200 -t "$PWD/shop" </dev/null >/tmp/cart.log 2>&1 &
sudo tee /etc/nginx/sites-enabled/default >/dev/null <<'NGINX'
server {
    listen 127.0.0.1:3000;
    client_max_body_size 16m;
    proxy_set_header x-mw-bench-auth "";
    proxy_set_header Host 127.0.0.1:8765;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $http_connection;
    proxy_http_version 1.1;
    location /cart/ { proxy_pass http://127.0.0.1:3200; }
    location / { proxy_pass http://127.0.0.1:3100; }
}
NGINX
sudo systemctl start nginx
curl -fsS --retry 30 --retry-all-errors --retry-delay 1 http://127.0.0.1:3000/api/health | jq -e '.database=="ok" and .version=="12.4.0"'
curl -fsS http://127.0.0.1:3000/cart/ | grep -i 'Your Store' > /dev/null
git -C cart-src diff --exit-code HEAD
git -C grafana diff --exit-code HEAD
printf '%s\n' "$GRAFANA_SHA" "$CART_SHA" > "$handoff/sources"
