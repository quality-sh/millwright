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
    def setUp(self):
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
        text = configuration(['unix:one', 'unix:two'], 'test-token', False)
        text = text.replace('127.0.0.1:8765', f'127.0.0.1:{self.port}')
        text = text.replace('/etc/ssl/certs/ca-certificates.crt', str(root / 'cert'))
        path.write_text(text.replace('http {', '''http {
    log_format fixture '$request_method $uri';
    server {
        listen unix:one ssl;
        listen unix:two ssl;
        ssl_certificate cert;
        ssl_certificate_key key;
        access_log origin.log fixture;
        location /drop { return 444; }
        location /error { return 500; }
        location / { return 200 "$connection:$connection_requests:$http_connection:$http_upgrade"; }
    }
'''))
        self.nginx = subprocess.Popen(['nginx', '-e', 'stderr', '-p', tmp.name, '-c', path],
                                      cwd=root, pass_fds=(fd,), env=dict(os.environ, NGINX=f'{fd};'))
        self.addCleanup(self.nginx.wait, timeout=5)
        self.addCleanup(self.nginx.terminate)

    def finish(self):
        self.nginx.send_signal(signal.SIGQUIT)
        self.assertEqual(self.nginx.wait(timeout=5), 0)

    def request(self, method='GET', path='/', headers=None):
        client = HTTPConnection('127.0.0.1', self.port, timeout=3)
        try:
            client.request(method, path, headers=headers or {})
            response = client.getresponse()
            return response.status, response.read().decode()
        finally:
            client.close()

    def test_tls_reuse_across_clients_and_websocket_upgrade(self):
        first, second, third = [self.request()[1].split(':') for _ in range(3)]
        self.assertNotEqual(first[0], second[0])
        self.assertEqual(third, [first[0], '2', '', ''])
        _, echo = self.request(headers={'Upgrade': 'websocket', 'Connection': 'Upgrade'})
        self.assertTrue(echo.endswith(':upgrade:websocket'), echo)

    def test_a_dropped_put_response_is_not_replayed(self):
        self.assertEqual(self.request('PUT', '/drop')[0], 502)
        self.finish()
        self.assertEqual(self.log.read_text().splitlines(), ['PUT /drop'])

    def test_relay_failure_is_distinct_from_an_http_error(self):
        self.assertEqual(self.request('GET', '/error')[0], 500)
        self.assertEqual(self.request('GET', '/drop/secret')[0], 502)
        self.finish()
        self.assertEqual(evidence(self.root), {'requests': 2, 'http_5xx': 1, 'missing_headers': 1,
                                               'errors': {'closed': 1}})

    def test_two_dropped_responses_do_not_suppress_the_next_get(self):
        self.assertEqual(self.request('POST', '/drop/1')[0], 502)
        self.assertEqual(self.request('POST', '/drop/2')[0], 502)
        self.assertEqual(self.request()[0], 200)
        self.finish()
        self.assertEqual(self.log.read_text().splitlines(), ['POST /drop/1', 'POST /drop/2', 'GET /'])


if __name__ == '__main__':
    unittest.main()
