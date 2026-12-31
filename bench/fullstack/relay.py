import json
import os
from pathlib import Path
import socket
import subprocess


def nginx_token(secret):
    if not secret or any(ord(c) < 32 or ord(c) == 127 for c in secret):
        raise ValueError('Invalid relay token')
    return json.dumps(secret.replace('$', '${dollar}'), ensure_ascii=False)


if __name__ == '__main__':
    root = os.environ['MW_RELAY_DIR']
    secret = os.environ.pop('CF_BENCH_AUTH')
    addresses = socket.getaddrinfo('mw-bench.quality.sh', 443, socket.AF_INET, socket.SOCK_STREAM)
    servers = ' '.join(f'server {ip}:443;' for ip in sorted({addr[0] for *_, addr in addresses}))
    config = Path(root) / 'nginx.conf'
    access = 'access_log off;'
    if os.environ.get('MW_STOCK_DIAGNOSTIC') == '1':
        access = '''
    map $uri $bucket { ~^/api/ api; ~^/public/ static; default other; }
    log_format diagnostic '$msec $request_time $status $bucket';
    access_log status.log diagnostic;
'''
    config.write_text('''
daemon off;
pid nginx.pid;
error_log stderr;
events { worker_connections 8192; }
http {
    ACCESS_LOG
    client_body_temp_path body;
    proxy_temp_path proxy;
    fastcgi_temp_path fastcgi;
    uwsgi_temp_path uwsgi;
    scgi_temp_path scgi;
    geo $dollar { default "$"; }
    map $http_upgrade $connection_upgrade { default upgrade; "" close; }
    upstream cloudflare { SERVERS }
    server {
        listen 127.0.0.1:8765;
        client_max_body_size 16m;
        location / {
            proxy_pass https://cloudflare;
            proxy_set_header Host mw-bench.quality.sh;
            proxy_ssl_name mw-bench.quality.sh;
            proxy_ssl_server_name on;
            proxy_ssl_verify on;
            proxy_ssl_verify_depth 5;
            proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
            proxy_http_version 1.1;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header x-mw-bench-auth TOKEN;
        }
    }
}
'''.replace('ACCESS_LOG', access).replace('SERVERS', servers).replace('TOKEN', nginx_token(secret)))
    subprocess.run(['/usr/sbin/nginx', '-e', 'stderr', '-p', root, '-c', config], check=True)
