set -euo pipefail
cell=$1
cd "$RUNNER_TEMP"
password=$(cat mw-password)
echo "::add-mask::$password"
if [[ $cell != 16-stock && $cell != 1-stock ]]; then
  sudo systemctl stop nginx
  sudo systemctl stop mw-cart.service || test "$(systemctl show -p LoadState --value mw-cart.service)" = not-found
  docker rm -fv grafana maria
  rm -rf -- mw-shop
fi
site=$(openssl rand -hex 32)
mkdir -m700 mw-shop
mkdir -m700 mw-shop/{sessions,root}
printf '%s\n' "$site" > mw-shop/site
git -C cart-src diff --exit-code HEAD
git -C grafana diff --exit-code HEAD
test -z "$(git -C cart-src status --porcelain)"
test -z "$(git -C grafana status --porcelain)"
cp -a cart-src/upload mw-shop/root/cart
maria=$(docker run -d --name maria -p 127.0.0.1:53306:3306 -e MARIADB_DATABASE=cart \
  --mount type=volume,destination=/var/lib/mysql \
  -e MARIADB_ROOT_PASSWORD="$password" "$MARIA_IMAGE")
grafana=$(docker run -d --name grafana -p 127.0.0.1:3100:3000 \
  --mount type=volume,destination=/var/lib/grafana \
  -v "$PWD/seed:/etc/grafana/provisioning:ro" -v "$PWD/grafana/devenv:/usr/share/grafana/devenv:ro" \
  -e GF_SECURITY_ADMIN_PASSWORD="$password" -e GF_DATABASE_WAL=true \
  -e GF_DATABASE_QUERY_RETRIES=20 -e GF_DATABASE_TRANSACTION_RETRIES=20 \
  -e GF_SERVER_ROOT_URL="$RELAY/" -e GF_LIVE_MAX_CONNECTIONS=512 \
  -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
  -e GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES=false -e GF_PLUGINS_PREINSTALL_DISABLED=true "$GRAFANA_IMAGE")
for _ in {1..60}; do
  if docker exec maria healthcheck.sh --connect --innodb_initialized; then break; fi
  sleep 1
done
docker exec maria healthcheck.sh --connect --innodb_initialized
php8.3 mw-shop/root/cart/install/cli_install.php install --username admin --email admin@example.org --password "$password" \
  --http_server "$RELAY/cart/" --db_driver mysqli --db_hostname 127.0.0.1 --db_port 53306 \
  --db_username root --db_password "$password" --db_database cart --db_prefix oc_ > /dev/null
test -s mw-shop/root/cart/config.php
mv mw-shop/root/cart/install mw-shop/installer
sudo systemd-run --quiet --collect --unit=mw-cart --uid="$(id -u)" --gid="$(id -g)" \
  --setenv=PHP_CLI_SERVER_WORKERS=16 /usr/bin/php8.3 -d "session.save_path=$PWD/mw-shop/sessions" \
  -S 127.0.0.1:3200 -t "$PWD/mw-shop/root"
php=$(systemctl show -p InvocationID --value mw-cart.service)
[[ $php =~ ^[0-9a-f]{32}$ ]]
printf 'add_header X-MW-PHP %s;\nadd_header Cache-Control "private, no-store";\n' "$php" |
  sudo tee /etc/nginx/mw-cart >/dev/null
printf 'add_header X-MW-Site %s;\nadd_header Cache-Control "private, no-store";\n' "$site" |
  sudo tee /etc/nginx/mw-site >/dev/null
sudo systemctl start nginx
curl -fsS --retry 30 --retry-all-errors --retry-delay 1 http://127.0.0.1:3000/api/health | jq -e '.database=="ok" and .version=="12.4.0"'
curl -fsS --retry 30 --retry-all-errors --retry-delay 1 --max-time 10 \
  http://127.0.0.1:3000/cart/ -o mw-shop/home
grep -qi 'Your Store' mw-shop/home
sudo systemctl is-active --quiet mw-cart.service
test "$(systemctl show -p InvocationID --value mw-cart.service)" = "$php"
volume() {
  docker inspect "$1" | jq -er --arg path "$2" '.[0].Mounts[] | select(.Destination==$path and .Type=="volume") | .Name'
}
jq -n --arg cell "$cell" --arg boot "$(cat /proc/sys/kernel/random/boot_id)" \
  --arg attempt "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --arg commit "$GITHUB_SHA" \
  --arg grafana "$grafana" --arg maria "$maria" --arg site "$(cat mw-shop/site)" --arg php "$php" \
  --arg sqlite "$(volume "$grafana" /var/lib/grafana)" --arg mysql "$(volume "$maria" /var/lib/mysql)" \
  '$ARGS.named' > "$cell.ready"
