from collections import Counter
import json
import os
from pathlib import Path
import re
import socket
import subprocess


def error_kind(line):
    if 'upstream timed out' in line and 'while connecting to upstream' in line:
        return 'connect_timeout'
    if 'no live upstreams' in line:
        return 'unavailable'
    if 'upstream prematurely closed' in line:
        return 'closed'
    return 'other'


def evidence(root):
    requests = http_errors = missing_headers = 0
    try:
        with (root / 'relay-errors.log').open(errors='replace') as log:
            errors = Counter(map(error_kind, log))
        with (root / 'responses.log').open() as log:
            for line in log:
                match = re.fullmatch(r'([1-5]\d\d) (-|\d+\.\d{3})\n', line)
                if not match:
                    return None
                requests += 1
                if match[1].startswith('5'):
                    if match[2] == '-':
                        missing_headers += 1
                    else:
                        http_errors += 1
    except (OSError, UnicodeError):
        return None
    return dict(requests=requests, http_5xx=http_errors, missing_headers=missing_headers, errors=errors)


def healthy(report):
    return (isinstance(report, dict) and type(report.get('requests')) is int and report['requests'] > 0
            and all(type(report.get(k)) is int and report[k] == 0 for k in ('http_5xx', 'missing_headers'))
            and report.get('errors') == {})


def nginx_token(secret):
    if not secret or any(ord(c) < 32 or ord(c) == 127 for c in secret):
        raise ValueError('Invalid relay token')
    return json.dumps(secret.replace('$', '${dollar}'), ensure_ascii=False)


def configuration(peers, secret, diagnostic):
    servers = ' '.join(f'server {peer} max_fails=0;' for peer in peers)
    access = ''
    if diagnostic:
        access = '''
    map $uri $route {
        /api/user/auth-tokens/rotate rotation;
        /user/auth-tokens/rotate rotation;
        ~^/api/ api;
        ~^/public/ static;
        default other;
    }
    map "$status:$upstream_http_location" $bucket {
        ~^3[0-9][0-9]:(http://127[.]0[.]0[.]1:8765)?/login([?]|$) to_login;
        ~^3[0-9][0-9]:(http://127[.]0[.]0[.]1:8765)?/user/auth-tokens/rotate([?]|$) to_rotation;
        default $route;
    }
    log_format diagnostic '$msec $request_time $status $bucket';
    access_log status.log diagnostic;
'''
    return '''
daemon off;
worker_shutdown_timeout 5s;
pid nginx.pid;
error_log relay-errors.log error;
events { worker_connections 8192; }
http {
    log_format responses '$status $upstream_header_time';
    access_log responses.log responses;
    ACCESS_LOG
    client_body_temp_path body;
    proxy_temp_path proxy;
    fastcgi_temp_path fastcgi;
    uwsgi_temp_path uwsgi;
    scgi_temp_path scgi;
    geo $dollar { default "$"; }
    map $http_upgrade $connection_upgrade { default upgrade; "" ""; }
    upstream cloudflare {
        SERVERS
        keepalive 128;
        keepalive_timeout 5s;
    }
    server {
        listen 127.0.0.1:8765;
        client_max_body_size 16m;
        location / {
            proxy_pass https://cloudflare;
            proxy_next_upstream off;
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
'''.replace('ACCESS_LOG', access).replace('SERVERS', servers).replace('TOKEN', nginx_token(secret))


if __name__ == '__main__':
    root = os.environ['MW_RELAY_DIR']
    secret = os.environ.pop('CF_BENCH_AUTH')
    addresses = socket.getaddrinfo('mw-bench.quality.sh', 443, socket.AF_INET, socket.SOCK_STREAM)
    peers = sorted({f'{addr[0]}:443' for *_, addr in addresses})
    config = Path(root) / 'nginx.conf'
    config.write_text(configuration(peers, secret, os.environ.get('MW_STOCK_DIAGNOSTIC') == '1'))
    command = ['/usr/sbin/nginx', '-e', 'stderr', '-p', root, '-c', str(config)]
    if os.environ.get('MW_STOCK_DIAGNOSTIC') == '1':
        os.execv(command[0], command)
    subprocess.run(command, check=True)
