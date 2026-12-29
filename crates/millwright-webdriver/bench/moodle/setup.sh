set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y apache2 libapache2-mod-php8.3 php8.3-{cli,pgsql,curl,gd,intl,mbstring,xml,zip,soap} python3-aiohttp
sudo update-alternatives --set php /usr/bin/php8.3
echo 'max_input_vars=6000
memory_limit=512M
opcache.enable_cli=1' | sudo tee /etc/php/8.3/{cli,apache2}/conf.d/99-moodle.ini
docker run -d --name pg -e POSTGRES_PASSWORD=bench -p 127.0.0.1:55432:5432 postgres:17 \
  -c max_connections=300 -c fsync=off -c synchronous_commit=off -c full_page_writes=off
cd upstream
php "$(which composer)" install --no-interaction --prefer-dist --no-scripts
composer show > ../results/packages
# Apache's systemd service has PrivateTmp. Both SAPIs must see the same sites.
mkdir -m 777 ../mdata ../bdata
cp "../$BENCH/config.php" .
sed -i "s/WIDTH/$W/;s|CHROME_WRAPPER|/tmp/moodle-chrome|" config.php
for i in $(seq 0 "$W"); do
  docker exec pg createdb -U postgres "site$i"
done
chmod o+x /home/runner
sudo tee /etc/apache2/sites-enabled/000-default.conf <<EOF
Listen 127.0.0.1:8080
<VirtualHost 127.0.0.1:8080>
  DocumentRoot $PWD/public
  CustomLog /var/log/apache2/moodle.log combined
  <Directory $PWD/public>
    Options FollowSymLinks
    Require local
    DirectoryIndex index.php
    FallbackResource /r.php
  </Directory>
</VirtualHost>
EOF
sudo systemctl restart apache2
cat /proc/sys/kernel/random/boot_id > public/bench-host.txt
