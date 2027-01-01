set -euo pipefail
handoff=/tmp/tunnel-handoff
mkdir -p "$handoff"
cat /proc/sys/kernel/random/boot_id > "$handoff/boot"
password=$(openssl rand -hex 32)
echo "::add-mask::$password"
(umask 077; printf %s "$password" > "$RUNNER_TEMP/mw-password")
printf %s "$password" | openssl pkeyutl -encrypt -pubin -inkey /tmp/key/bench.pub \
  -pkeyopt rsa_padding_mode:oaep -out "$handoff/session.enc"
sudo apt-get update -qq
sudo apt-get install -y nginx php8.3-{cli,mysql,curl,gd,mbstring,xml,zip}
sudo systemctl stop nginx
cd "$RUNNER_TEMP"
git clone --depth=1 --branch v12.4.0 --filter=blob:none --sparse https://github.com/grafana/grafana grafana
git -C grafana sparse-checkout set devenv/dev-dashboards
test "$(git -C grafana rev-parse HEAD)" = "$GRAFANA_SHA"
mkdir -p seed/{datasources,dashboards}
cp grafana/devenv/dashboards.yaml seed/dashboards/
cp grafana/devenv/datasources.yaml seed/datasources/
git clone --depth=1 --branch 3.0.4.1 https://github.com/opencart/opencart cart-src
test "$(git -C cart-src rev-parse HEAD)" = "$CART_SHA"
sudo tee /etc/nginx/sites-enabled/default >/dev/null <<'NGINX'
server {
    listen 127.0.0.1:3000;
    client_max_body_size 16m;
    proxy_set_header x-mw-bench-auth "";
    proxy_set_header Host 127.0.0.1:8765;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $http_connection;
    proxy_http_version 1.1;
    location = /api/health {
        include /etc/nginx/mw-site;
        proxy_pass http://127.0.0.1:3100;
    }
    location = /cart/ {
        include /etc/nginx/mw-cart;
        proxy_pass http://127.0.0.1:3200;
    }
    location /cart/ { proxy_pass http://127.0.0.1:3200; }
    location / { proxy_pass http://127.0.0.1:3100; }
}
NGINX
initial=16-stock
if [[ ${MW_STOCK_DIAGNOSTIC:-0} == 1 ]]; then initial=1-stock; fi
bash "$GITHUB_WORKSPACE/bench/fullstack/reset.sh" "$initial"
docker image inspect -f '{{index .RepoDigests 0}}' "$GRAFANA_IMAGE" "$MARIA_IMAGE" > "$handoff/images"
docker exec grafana sh -c 'cd /usr/share/grafana && sha256sum public/build/*.js' > "$handoff/build.sha256"
printf '%s\n' "$GRAFANA_SHA" "$CART_SHA" > "$handoff/sources"
