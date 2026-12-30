import json
import os
from pathlib import Path
import subprocess
import tempfile

secret = os.environ.pop('CF_BENCH_AUTH')
with tempfile.TemporaryDirectory() as root:
    config = Path(root) / 'nginx.conf'
    config.write_text('''
daemon off;
pid nginx.pid;
error_log stderr;
events { worker_connections 8192; }
http {
    access_log off;
    client_body_temp_path body;
    proxy_temp_path proxy;
    fastcgi_temp_path fastcgi;
    uwsgi_temp_path uwsgi;
    scgi_temp_path scgi;
    map $http_upgrade $connection_upgrade { default upgrade; "" close; }
    server {
        listen 127.0.0.1:8765;
        client_max_body_size 16m;
        location / {
            proxy_pass https://mw-bench.quality.sh;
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
'''.replace('TOKEN', json.dumps(secret.replace('$', '\\$'))))
    subprocess.run(['/usr/sbin/nginx', '-e', 'stderr', '-p', root, '-c', config], check=True)
