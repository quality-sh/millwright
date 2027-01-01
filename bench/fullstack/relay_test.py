from http.client import HTTPConnection
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import unittest

from relay import configuration, evidence


class Relay(unittest.TestCase):
    def start(self, diagnostic=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.root = root
        self.log = root / 'origin.log'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
                        '-nodes', '-subj', '/CN=mw-bench.quality.sh', '-days', '1',
                        '-keyout', 'key', '-out', 'cert'], cwd=root, check=True, stderr=subprocess.PIPE)
        listener = socket.socket()
        self.addCleanup(listener.close)
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        self.port = listener.getsockname()[1]
        fd = listener.fileno()
        path = root / 'nginx.conf'
        text = configuration(['unix:one', 'unix:two'], 'test-token', diagnostic)
        text = text.replace('127.0.0.1:8765', f'127.0.0.1:{self.port}')
        text = text.replace('/etc/ssl/certs/ca-certificates.crt', str(root / 'cert'))
        path.write_text(text.replace('http {', '''http {
    log_format fixture '$request_method $uri';
    log_format reuse '$connection $connection_requests $content_length';
    server {
        listen unix:one ssl;
        listen unix:two ssl;
        ssl_certificate cert;
        ssl_certificate_key key;
        access_log origin.log fixture;
        access_log reuse.log reuse;
        location /drop { return 444; }
        location /error { return 500; }
        location /login-redirect { return 302 "http://127.0.0.1:8765/login?redirectTo=private"; }
        location /rotate-redirect { return 302 "http://127.0.0.1:8765/user/auth-tokens/rotate?private"; }
        location /unrelated { return 302 "https://private.example/login"; }
        location / { return 200 "$connection:$connection_requests:$http_connection:$http_upgrade"; }
    }
'''))
        cmd = ['nginx', '-e', 'stderr', '-p', tmp.name, '-c', path]
        if diagnostic:
            cmd = ['bash', '-ec', 'source "$1"; shift; "$@" & pid=$!; read -r; drain_relay "$pid"',
                   'relay', Path(__file__).with_name('drain.sh').resolve(), *cmd]
        self.nginx = subprocess.Popen(cmd, cwd=root, pass_fds=(fd,), stdin=subprocess.PIPE,
                                      env=dict(os.environ, NGINX=f'{fd};', MW_RELAY_DIR=tmp.name))
        self.addCleanup(self.nginx.stdin.close)
        self.addCleanup(self.nginx.wait, timeout=5)
        self.addCleanup(self.nginx.terminate)

    def finish(self):
        self.nginx.send_signal(signal.SIGQUIT)
        self.assertEqual(self.nginx.wait(timeout=5), 0)

    def request(self, method='GET', path='/', headers=None, body=None):
        client = HTTPConnection('127.0.0.1', self.port, timeout=3)
        try:
            client.request(method, path, headers=headers or {}, body=body)
            response = client.getresponse()
            return response.status, response.read().decode()
        finally:
            client.close()

    def test_tls_reuse_across_clients_and_websocket_upgrade(self):
        self.start()
        first, second, third = [self.request()[1].split(':') for _ in range(3)]
        self.assertNotEqual(first[0], second[0])
        self.assertEqual(third, [first[0], '2', '', ''])
        _, echo = self.request(headers={'Upgrade': 'websocket', 'Connection': 'Upgrade'})
        self.assertTrue(echo.endswith(':upgrade:websocket'), echo)

    def test_a_dropped_put_response_is_not_replayed(self):
        self.start()
        self.assertEqual(self.request('PUT', '/drop')[0], 502)
        self.finish()
        self.assertEqual(self.log.read_text().splitlines(), ['PUT /drop'])

    def test_a_dropped_buffered_put_on_a_reused_connection_is_not_replayed(self):
        self.start()
        for _ in range(2):
            self.assertEqual(self.request()[0], 200)
        self.assertEqual(self.request('PUT', '/drop', body=b'x' * 4096)[0], 502)
        self.finish()
        self.assertEqual(self.log.read_text().splitlines(), ['GET /', 'GET /', 'PUT /drop'])
        first, second, put = [line.split() for line in (self.root / 'reuse.log').read_text().splitlines()]
        self.assertNotEqual(first[0], second[0])
        self.assertEqual(put, [first[0], '2', '4096'])

    def test_diagnostic(self):
        self.start(diagnostic=True)
        for path in ('/login-redirect', '/rotate-redirect', '/unrelated', '/api/user/auth-tokens/rotate'):
            self.request(path=path+'?private')
        self.nginx.communicate(input=b'\n', timeout=8)
        self.assertEqual(self.nginx.returncode, 0)
        self.assertTrue((self.root / 'drained').exists())
        log = (self.root / 'status.log').read_text()
        self.assertNotIn('private', log)
        self.assertEqual([line.split()[3:] for line in log.splitlines()],
                         [['to_login'], ['to_rotation'], ['other'], ['rotation']])

    def test_relay_failure_is_distinct_from_an_http_error(self):
        self.start()
        self.assertEqual(self.request('GET', '/error')[0], 500)
        self.assertEqual(self.request('GET', '/drop/secret')[0], 502)
        self.finish()
        self.assertEqual(evidence(self.root), {'requests': 2, 'http_5xx': 1, 'missing_headers': 1,
                                               'errors': {'closed': 1}})

    def test_two_dropped_responses_do_not_suppress_the_next_get(self):
        self.start()
        self.assertEqual(self.request('POST', '/drop/1')[0], 502)
        self.assertEqual(self.request('POST', '/drop/2')[0], 502)
        self.assertEqual(self.request()[0], 200)
        self.finish()
        self.assertEqual(self.log.read_text().splitlines(), ['POST /drop/1', 'POST /drop/2', 'GET /'])


if __name__ == '__main__':
    unittest.main()
