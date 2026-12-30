import sys
import ssl
import subprocess
import json
import os
import websocket
from urllib.request import urlopen
from urllib.error import HTTPError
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
        if self.path in ("/stall", "/image"):
            self.server.waiting.set()
            self.server.release.wait(5)
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        html = '<meta name="viewport" content="width=device-width"><input><button onclick="document.title=\'clicked\'">Go</button><a download="test.txt" href="data:text/plain,downloaded">download</a>'
        if self.path == "/eager":
            html += '<img src="/image">'
        if self.path == "/cross":
            html += f'<iframe src="http://127.0.0.1:{self.server.server_port}/deep"></iframe>'
        if self.path == "/before":
            html += "<script>onbeforeunload=e=>e.preventDefault()</script>"
        if self.path == "/":
            html += f'<iframe src="/same"></iframe><iframe src="http://localhost:{self.server.server_port}/cross"></iframe>'
        if self.server.packed:
            html = html.replace(
                f"http://localhost:{self.server.server_port}", ""
            ).replace(f"http://127.0.0.1:{self.server.server_port}", "")
        self.wfile.write(html.encode())


def fixture(packed=False):
    server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    server.packed = packed
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_port}/"


class Enterprise(unittest.TestCase):
    def start(self, **prefs):
        options = webdriver.ChromeOptions()
        for key, value in prefs.items():
            options.add_experimental_option(key, value)
        d = webdriver.Remote(endpoint, options=options)
        self.addCleanup(d.quit)
        d.get(url)
        return d

    def test_cdp(self):
        d = self.start()
        ws = d.capabilities["se:cdp"]
        self.assertTrue(
            ws.startswith(
                endpoint.replace("http:", "ws:") + "/session/" + d.session_id + "/"
            )
        )
        with self.assertRaises(HTTPError) as error:
            urlopen(endpoint + "/json/list")
        self.assertEqual(error.exception.code, 404)
        error.exception.close()
        for address, suppress in [(ws + "1", True), (ws, False)]:
            with self.assertRaises(websocket.WebSocketBadStatusException):
                websocket.create_connection(
                    address, suppress_origin=suppress, timeout=2
                )
        socket = websocket.create_connection(ws, suppress_origin=True, timeout=2)
        self.addCleanup(socket.close)
        socket.ping(b"alive")
        self.assertEqual(
            socket.recv_data(control_frame=True), (websocket.ABNF.OPCODE_PONG, b"alive")
        )
        socket.pong(b"alive")
        for method in [
            "Runtime.evaluate",
            "Target.getTargets",
            "Network.setBlockedURLs",
            "Storage.getCookies",
            "Browser.getVersion",
        ]:
            socket.send(
                json.dumps(dict(id=1, method=method, params={"expression": "1+1"}))
            )
            reply = json.loads(socket.recv())
            if method == "Runtime.evaluate":
                self.assertEqual(reply["result"]["result"]["value"], 2)
            else:
                self.assertIn("error", reply)

    def test_download_isolation(self):
        with (
            tempfile.TemporaryDirectory() as outside,
            tempfile.TemporaryDirectory(dir=os.environ["DOWNLOAD_ROOT"]) as inside,
        ):
            link = Path(inside) / "link"
            link.symlink_to(outside)
            for path in [outside, str(link), inside + "/.."]:
                with self.assertRaises(InvalidArgumentException):
                    self.start(prefs={"download.default_directory": path})

    def test_padded_frame_clip(self):
        d = self.start()
        d.execute_script(
            "document.documentElement.style.scrollBehavior='smooth';document.querySelector('iframe').style.cssText='display:block;margin-top:1600px;padding:31px 49px;border:6px solid black;width:320px;height:170px'"
        )
        d.switch_to.frame(0)
        d.execute_script(
            "document.body.style.height='2000px';const b=document.querySelector('button');b.textContent='';b.style.cssText='margin-top:1100px;display:block;background:#00ff00;border:0;width:34px;height:26px'"
        )
        button = d.find_element(By.TAG_NAME, "button")
        button.click()
        self.assertEqual(d.execute_script("return document.title"), "clicked")
        pixel = d.execute_async_script(
            "const img=new Image(),done=arguments[1];img.onload=()=>{const c=document.createElement('canvas').getContext('2d');c.drawImage(img,0,0);done([...c.getImageData(15,10,1,1).data])};img.onerror=()=>done([]);img.src='data:image/png;base64,'+arguments[0]",
            button.screenshot_as_base64,
        )
        self.assertEqual(pixel, [0, 255, 0, 255])

    def test_modified_array(self):
        d = self.start()
        d.execute_script(
            "Array.prototype.toJSON=()=>42;Array.prototype[Symbol.iterator]=function*(){}"
        )
        self.assertEqual(d.execute_script("return [1,2]"), [1, 2])

    def test_lost_pending_window(self):
        d = self.start()
        with self.assertRaises(JavascriptException):
            d.execute_script("const a=[window.open()];a.push(a);return a")
        self.assertEqual(d.execute_script("return 1"), 1)
        self.assertEqual(
            d.execute_script("return [function(){},Symbol(),1n]"), [{}, None, None]
        )

    def test_multiple_files(self):
        d = self.start()
        d.execute_script(
            "document.querySelector('input').type='file';document.querySelector('input').multiple=true"
        )
        field = d.find_element(By.TAG_NAME, "input")
        with tempfile.TemporaryDirectory() as folder:
            for name in ["first", "second", "third"]:
                path = Path(folder) / name
                path.write_text(name)
                field.send_keys(str(path))
        self.assertEqual(
            d.execute_script("return Array.from(arguments[0].files,f=>f.name)", field),
            ["first", "second", "third"],
        )

    def test_preset(self):
        d = self.start(mobileEmulation={"deviceName": "iPhone 12 Pro"})
        self.assertEqual(
            d.execute_script("return [screen.width,screen.height]"), [390, 844]
        )

    def test_child_dialog_and_cookie(self):
        d = self.start()
        d.switch_to.frame(1)
        d.execute_script('alert("inside")')
        self.assertEqual(d.switch_to.alert.text, "inside")
        d.switch_to.alert.accept()
        d.add_cookie({"name": "child", "value": "1", "domain": "localhost"})
        self.assertEqual(d.get_cookie("child")["value"], "1")
        d.switch_to.default_content()
        self.assertIsNone(d.get_cookie("child"))

    def test_focused_navigation(self):
        d = self.start()
        d.switch_to.frame(1)
        d.switch_to.frame(0)
        self.assertEqual(d.execute_script("return location.pathname"), "/deep")
        d.switch_to.parent_frame()
        d.execute_script("location.href=arguments[0]", url + "moved")
        WebDriverWait(d, 3, ignored_exceptions=(JavascriptException,)).until(
            lambda driver: driver.execute_script("return location.pathname") == "/moved"
        )
        d.execute_script("top.location.href=arguments[0]", url + "new")
        WebDriverWait(d, 3).until(lambda driver: driver.current_url == url + "new")
        self.assertTrue(d.execute_script("return window===top"))

    def test_window_geometry(self):
        options = webdriver.ChromeOptions()
        options.add_argument("--window-size=750,540")
        d = webdriver.Remote(endpoint, options=options)
        self.addCleanup(d.quit)
        self.assertEqual(d.get_window_rect()["width"], 750)
        d.set_window_rect(width=650, height=450)
        d.switch_to.window(d.current_window_handle)
        self.assertEqual(d.get_window_rect()["width"], 650)

    def test_beforeunload_auto_accept(self):
        for action in (
            "accept",
            "dismiss",
            "ignore",
            "accept and notify",
            "dismiss and notify",
        ):
            for policy in (action, {"beforeUnload": action}, {"default": action}):
                with self.subTest(policy=policy):
                    options = webdriver.ChromeOptions()
                    options.set_capability("unhandledPromptBehavior", policy)
                    with webdriver.Remote(endpoint, options=options) as d:
                        d.set_page_load_timeout(3)
                        d.get(url + "before")
                        d.find_element(By.TAG_NAME, "input").send_keys("active")
                        d.get(url + "after")
                        self.assertEqual(d.current_url, url + "after")

    def test_http_proxy(self):
        target = "http://proxy-test.invalid/probe"

        class Proxy(Fixture):
            def do_GET(self):
                if self.path != target:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(b"<title>via local proxy</title>")

        with ThreadingHTTPServer(("127.0.0.1", 0), Proxy) as proxy:
            threading.Thread(target=proxy.serve_forever, daemon=True).start()
            try:
                options = webdriver.ChromeOptions()
                options.set_capability(
                    "proxy",
                    dict(
                        proxyType="manual", httpProxy=f"127.0.0.1:{proxy.server_port}"
                    ),
                )
                with webdriver.Remote(endpoint, options=options) as d:
                    d.get(target)
                    self.assertEqual(d.title, "via local proxy")
            finally:
                proxy.shutdown()

    def test_navigation_strategy(self):
        for strategy, path in [("none", "stall"), ("eager", "eager")]:
            with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
                server.waiting = threading.Event()
                server.release = threading.Event()
                server.packed = False
                threading.Thread(target=server.serve_forever, daemon=True).start()
                options = webdriver.ChromeOptions()
                options.page_load_strategy = strategy
                with webdriver.Remote(endpoint, options=options) as d:
                    d.set_page_load_timeout(2)
                    try:
                        d.get(f"http://127.0.0.1:{server.server_port}/{path}")
                        self.assertTrue(server.waiting.wait(2))
                        if strategy == "eager":
                            self.assertEqual(
                                d.execute_script("return document.readyState"),
                                "interactive",
                            )
                    finally:
                        server.release.set()
                        server.shutdown()

    def test_certificates(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server,
        ):
            key = Path(directory) / "key"
            cert = Path(directory) / "cert"
            subprocess.run(
                [
                    "openssl",
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-keyout",
                    key,
                    "-out",
                    cert,
                    "-subj",
                    "/CN=localhost",
                ],
                check=True,
                stderr=subprocess.PIPE,
            )
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            server.socket = tls.wrap_socket(server.socket, server_side=True)
            server.packed = False
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.shutdown)
            options = webdriver.ChromeOptions()
            options.accept_insecure_certs = True
            with webdriver.Remote(endpoint, options=options) as d:
                d.get(f"https://localhost:{server.server_port}/tls")
                self.assertTrue(d.find_element(By.TAG_NAME, "button"))

    def test_mobile(self):
        d = self.start(
            mobileEmulation=dict(
                deviceMetrics=dict(width=390, height=820, pixelRatio=2, touch=True),
                userAgent="Enterprise/1",
            )
        )
        self.assertEqual(
            d.execute_script(
                "return [screen.width,screen.height,devicePixelRatio,navigator.maxTouchPoints>0,navigator.userAgent]"
            ),
            [390, 820, 2, True, "Enterprise/1"],
        )
        self.assertTrue(d.capabilities["se:cdp"].startswith("ws://"))

    def test_download(self):
        with tempfile.TemporaryDirectory(dir=os.environ["DOWNLOAD_ROOT"]) as path:
            d = self.start(prefs={"download.default_directory": path})
            d.find_element(By.TAG_NAME, "a").click()
            file = Path(path) / "test.txt"
            WebDriverWait(d, 3).until(lambda _: file.is_file())
            self.assertEqual(file.read_text(), "downloaded")

    def test_frame(self):
        d = self.start()
        d.switch_to.frame(d.find_elements(By.TAG_NAME, "iframe")[1])
        d.find_element(By.TAG_NAME, "input").send_keys("test")
        d.find_element(By.TAG_NAME, "button").click()
        self.assertEqual(
            d.execute_script(
                'return [location.hostname,document.title,document.querySelector("input").value]'
            ),
            ["localhost", "clicked", "test"],
        )
        d.switch_to.parent_frame()
        self.assertEqual(d.execute_script("return location.hostname"), "127.0.0.1")

    def test_serialization(self):
        d = self.start()
        self.assertEqual(d.execute_script("return new Date(0)"), {})
        self.assertEqual(
            d.execute_script("return {toJSON(){return 'custom'}}"), "custom"
        )
        self.assertEqual(
            d.execute_script("return Object.create({toJSON(){return 42}})"), {}
        )
        self.assertEqual(
            d.execute_script("return {window:self,self:self}").keys(),
            {"window", "self"},
        )
        self.assertEqual(
            d.execute_async_script(
                'arguments[0]([document.body.classList, document.querySelectorAll("input"),window])'
            )[0],
            [],
        )
        self.assertEqual(
            d.execute_script("return await Promise.resolve({toJSON(){return [1,2]}})"),
            [1, 2],
        )
        with self.assertRaises(JavascriptException):
            d.execute_script("let a = {}; a.a=a; return a")

    def test_child_history(self):
        d = self.start()
        d.set_page_load_timeout(2)
        for index in (0, 1):
            frame = d.find_elements(By.TAG_NAME, "iframe")[index]
            d.execute_async_script(
                "const [f,done]=arguments; f.onload=()=>done(); f.src+='2'", frame
            )
            d.back()
            d.switch_to.frame(frame)
            self.assertFalse(d.execute_script('return location.href.endsWith("2")'))
            d.switch_to.parent_frame()
            d.forward()
            d.switch_to.frame(frame)
            self.assertTrue(d.execute_script('return location.href.endsWith("2")'))
            d.switch_to.parent_frame()

    def test_window_handles(self):
        d = self.start()
        windows = d.execute_script("return [window, {popup: window.open()}]")
        self.assertEqual(
            {next(iter(windows[0].values())), next(iter(windows[1]["popup"].values()))},
            set(d.window_handles),
        )
        self.assertTrue(d.execute_script("return arguments[0] === window", windows[0]))

    def test_forward(self):
        d = self.start()
        d.get(url + "before")
        d.get(url + "after")
        d.back()
        d.find_element(By.TAG_NAME, "input").send_keys("bar")
        d.forward()
        self.assertEqual(d.current_url, url + "after")

    def test_cookie(self):
        d = self.start()
        with self.assertRaises(InvalidArgumentException):
            d.add_cookie(dict(name="a", value="b", expiry=-1))
        d.add_cookie(dict(name="a", value="b", httpOnly=True))
        self.assertEqual(d.get_cookie("a")["sameSite"], "Lax")


if __name__ == "__main__":
    endpoint = sys.argv.pop(1)
    url = fixture()
    unittest.main()
