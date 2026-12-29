import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from selenium import webdriver
from selenium.common.exceptions import InvalidArgumentException, JavascriptException
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        html = '<meta name="viewport" content="width=device-width"><input><button onclick="document.title=\'clicked\'">Go</button><a download="test.txt" href="data:text/plain,downloaded">download</a>'
        if self.path == '/before':
            html += '<script>onbeforeunload=e=>e.preventDefault()</script>'
        if self.path == '/':
            html += f'<iframe src="/same"></iframe><iframe src="http://localhost:{self.server.server_port}/cross"></iframe>'
        self.wfile.write(html.encode())


def fixture():
    server = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f'http://127.0.0.1:{server.server_port}/'


class Enterprise(unittest.TestCase):
    def start(self, **prefs):
        options = webdriver.ChromeOptions()
        for key, value in prefs.items():
            options.add_experimental_option(key, value)
        d = webdriver.Remote(endpoint, options=options)
        self.addCleanup(d.quit)
        d.get(url)
        return d

    def test_mobile(self):
        d = self.start(mobileEmulation=dict(deviceMetrics=dict(width=390, height=820, pixelRatio=2, touch=True), userAgent='Enterprise/1'))
        self.assertEqual(d.execute_script('return [screen.width,screen.height,devicePixelRatio,navigator.maxTouchPoints>0,navigator.userAgent]'), [390,820,2,True,'Enterprise/1'])
        self.assertTrue(d.capabilities['se:cdp'].startswith('ws://'))

    def test_download(self):
        with tempfile.TemporaryDirectory() as path:
            d = self.start(prefs={'download.default_directory': path})
            d.find_element(By.TAG_NAME,'a').click()
            file = Path(path)/'test.txt'
            WebDriverWait(d, 3).until(lambda _: file.is_file())
            self.assertEqual(file.read_text(), 'downloaded')

    def test_frame(self):
        d = self.start()
        d.switch_to.frame(d.find_elements(By.TAG_NAME,'iframe')[1])
        d.find_element(By.TAG_NAME,'input').send_keys('test')
        d.find_element(By.TAG_NAME,'button').click()
        self.assertEqual(d.execute_script('return [location.hostname,document.title,document.querySelector("input").value]'), ['localhost','clicked','test'])
        d.switch_to.parent_frame()
        self.assertEqual(d.execute_script('return location.hostname'), '127.0.0.1')

    def test_serialization(self):
        d = self.start()
        self.assertEqual(d.execute_async_script('arguments[0]([document.body.classList, document.querySelectorAll("input"),window])')[0], [])
        with self.assertRaises(JavascriptException):
            d.execute_script('let a = {}; a.a=a; return a')

    def test_forward(self):
        d = self.start()
        d.get(url+'before')
        d.get(url+'after')
        d.back()
        d.find_element(By.TAG_NAME, 'input').send_keys('bar')
        d.forward()
        self.assertEqual(d.current_url, url+'after')

    def test_cookie(self):
        d = self.start()
        with self.assertRaises(InvalidArgumentException):
            d.add_cookie(dict(name='a',value='b',expiry=-1))
        d.add_cookie(dict(name='a',value='b',httpOnly=True))
        self.assertEqual(d.get_cookie('a')['sameSite'],'Lax')


if __name__ == '__main__':
    endpoint = sys.argv.pop(1)
    url = fixture()
    unittest.main()
