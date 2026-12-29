import argparse
import json
import os
import random
import subprocess
import time
from collections import Counter
from contextlib import ExitStack
from http.client import HTTPConnection
from urllib.parse import urlsplit
from enterprise import fixture

ELEMENT = "element-6066-11e4-a52e-4f735466cecf"
EXPIRY = int(time.time()) + 86400
VERSION = "151.0.7922.34"


class Driver:
    def __init__(self, endpoint, oracle, stack):
        self.conn = HTTPConnection(urlsplit(endpoint).netloc, timeout=15)
        stack.callback(self.conn.close)
        self.path = "/session"
        options = {
            "browserName": "chrome",
            "unhandledPromptBehavior": "ignore",
            "timeouts": {"pageLoad": 5000, "script": 3000},
        }
        if oracle:
            options["goog:chromeOptions"] = dict(
                binary=os.environ["ORACLE_BIN"], args=["--no-sandbox", "--headless"]
            )
        result, session = self.call(
            "POST", "", {"capabilities": {"alwaysMatch": options}}
        )
        assert result == (200, None), session
        self.path += "/" + session["sessionId"]
        stack.callback(self.call, "DELETE", "")
        caps = session["capabilities"]
        assert caps["browserVersion"] == VERSION, caps
        if oracle:
            assert caps["chrome"]["chromedriverVersion"].split()[0] == VERSION
        self.tabs = [self.call("GET", "window")[1]]
        self.elements = []
        self.shadow = "missing"
        self.caps = caps

    def call(self, method, path, data=None):
        body = json.dumps(data or {}) if method == "POST" else None
        self.conn.request(
            method,
            self.path + ("/" + path if path else ""),
            body,
            {"Content-Type": "application/json"},
        )
        response = self.conn.getresponse()
        value = json.loads(response.read())["value"]
        return (
            response.status,
            value["error"] if response.status >= 400 else None,
        ), value

    def script(self, script):
        return self.call("POST", "execute/sync", dict(script=script, args=[]))

    def snapshot(self):
        status, dom = self.script(
            'return [location.protocol.startsWith("http")?location.pathname:"initial",document.title,document.querySelector("input")?.value,document.querySelectorAll("iframe").length,document.querySelector("#host")?.shadowRoot?.textContent,document.body.dataset.mutated]'
        )
        if status[0] != 200:
            return status
        cookies, values = self.call("GET", "cookie")
        return (
            dom,
            cookies,
            sorted(values, key=lambda c: c["name"]) if cookies[0] == 200 else None,
        )

    def step(self, op, url):
        def post(path, **params):
            return self.call("POST", path, params)

        if op in ("navigate", "second"):
            return [post("url", url=url + ("other" if op == "second" else ""))[0]]
        if op in ("refresh", "forward", "back"):
            return [post(op)[0]]
        if op in ("date", "cycle", "window", "shadow", "removeFrame", "childNav"):
            js = {
                "date": "return new Date(0)",
                "cycle": "let a={};a.a=a;return a",
                "window": "return window",
                "shadow": 'const host=document.querySelector("#host")||document.body.appendChild(document.createElement("div"));host.id="host";const root=host.shadowRoot||host.attachShadow({mode:"open"});root.innerHTML="<b>shadow</b>";return root',
                "removeFrame": 'document.querySelector("iframe:last-of-type")?.remove()',
                "childNav": 'return new Promise(done=>{const f=document.querySelector("iframe:last-of-type"); if(!f)return done(false); f.onload=()=>done(true);f.src+="?changed"})',
            }[op]
            status, value = self.script(js)
            if status[0] != 200:
                return [status]
            if op == "shadow":
                self.shadow = value["shadow-6066-11e4-a52e-4f735466cecf"]
                return [status]
            if op == "window":
                return [status, sorted(value)]
            return [status, value]
        if op == "shadowFind":
            status, value = post(
                f"shadow/{self.shadow}/element", using="css selector", value="b"
            )
            if status[0] == 200:
                self.elements.append(value[ELEMENT])
            return [status]
        if op in ("same", "cross", "top"):
            return [post("frame", id={"same": 0, "cross": 1, "top": None}[op])[0]]
        if op == "parent":
            return [post("frame/parent")[0]]
        if op in ("input", "button"):
            status, value = post("element", using="css selector", value=op)
            if status[0] == 200:
                self.elements.append(value[ELEMENT])
            return [status]
        if op in ("detach", "mutate"):
            return [
                self.script(
                    'document.querySelector("input")?.remove()'
                    if op == "detach"
                    else 'document.body.dataset.mutated="yes"'
                )[0]
            ]
        if op.startswith(("click:", "keys:", "read:")):
            kind, index = op.split(":")
            key = (
                self.elements[int(index) % len(self.elements)]
                if self.elements
                else "missing"
            )
            path = f"element/{key}/"
            if kind == "read":
                status, value = self.call("GET", path + "name")
                return [status, value if status[0] == 200 else None]
            return [
                (
                    post(path + "value", text="a")
                    if kind == "keys"
                    else post(path + "click")
                )[0]
            ]
        if op.startswith("cookie:"):
            _, policy, http, domain = op.split(":")
            cookie = dict(
                name="probe",
                value="one",
                path="/",
                httpOnly=http == "1",
                sameSite=policy,
                expiry=EXPIRY,
            )
            if domain:
                status, host = self.script("return location.hostname")
                if status[0] == 200:
                    cookie["domain"] = domain if host.endswith(".localhost") else host
            return [post("cookie", cookie=cookie)[0]]
        if op == "get":
            status, value = self.call("GET", "cookie/probe")
            return [status, value if status[0] == 200 else None]
        if op == "delete":
            return [self.call("DELETE", "cookie/probe")[0]]
        if op == "actions":
            return [
                post(
                    "actions",
                    actions=[
                        dict(
                            type="key",
                            id="k",
                            actions=[
                                dict(type=t, value="x") for t in ("keyDown", "keyUp")
                            ],
                        )
                    ],
                )[0]
            ]
        if op in ("mouse", "pen", "touch"):
            actions = [
                dict(type="pointerMove", x=35, y=35),
                dict(type="pointerDown", button=0, pressure=0.4),
                dict(type="pointerUp", button=0),
            ]
            return [
                post(
                    "actions",
                    actions=[
                        dict(
                            type="pointer",
                            id=op,
                            parameters=dict(pointerType=op),
                            actions=actions,
                        )
                    ],
                )[0]
            ]
        if op == "alert":
            return [self.script('alert("hi")')[0]]
        if op in ("accept", "dismiss"):
            return [post("alert/" + op)[0]]
        if op == "alertText":
            status, value = self.call("GET", "alert/text")
            return [status, value if status[0] == 200 else None]
        raise ValueError(op)


def compare(args, url, sequence):
    with ExitStack() as stack:
        drivers = [Driver(args.oracle, True, stack), Driver(args.rust, False, stack)]
        if args.pack_renderers:
            assert "se:cdp" not in drivers[1].caps
        for index, op in enumerate(["navigate", *sequence]):
            observations = [(d.step(op, url), d.snapshot()) for d in drivers]
            if (
                op == "date"
                and observations[0][1] == observations[1][1]
                and [item[0] for item in observations]
                == [[(200, None), {}], [(200, None), "1970-01-01T00:00:00.000Z"]]
            ):
                args.date_differences += 1
                continue
            if observations[0] != observations[1]:
                return index, observations
    return None


def shrink(args, url, sequence):
    size = len(sequence) // 2
    while size:
        for i in range(len(sequence) - size + 1):
            candidate = sequence[:i] + sequence[i + size :]
            if compare(args, url, candidate):
                sequence = candidate
                break
        else:
            size //= 2
    return sequence


def generate(rng, packed):
    depth = refs = 0
    alert = shadow = False
    history = 0
    for _ in range(rng.randint(18, 40)):
        weights = dict(
            navigate=3,
            second=1,
            refresh=2,
            back=2,
            forward=2,
            input=4,
            button=3,
            detach=2,
            mutate=1,
            alert=3,
            shadow=3,
            date=2,
            cycle=2,
            window=2,
            get=2,
            delete=1,
            cookie=4,
            mouse=2,
            pen=2,
            touch=2,
            actions=1,
        )
        if not history:
            del weights["back"]
        if alert:
            weights = dict(alertText=4, accept=3, dismiss=3, input=3, date=2, get=2)
        else:
            if depth == 0:
                weights.update(same=4, removeFrame=2, childNav=2)
                if not packed:
                    weights.update(cross=8)
            if depth:
                weights.update(top=5, parent=4)
                if depth == 1 and not packed:
                    weights.update(same=7, removeFrame=3, childNav=3)
            if shadow:
                weights["shadowFind"] = 5
            if refs:
                weights.update(click=4, read=5, keys=3)
        op = rng.choices(list(weights), list(weights.values()))[0]
        if op in ("navigate", "second", "childNav"):
            history += 1
        if op == "back":
            history -= 1
        if op in ("top", "navigate", "second", "back", "refresh", "forward"):
            depth = 0
        if op == "parent":
            depth = max(0, depth - 1)
        if op in ("same", "cross"):
            depth += 1
        if op in ("button", "input", "shadowFind"):
            refs += 1
        if op == "shadow":
            shadow = True
        if op == "alert":
            alert = True
        if op in ("accept", "dismiss"):
            alert = False
        if op in ("read", "keys", "click"):
            op += f":{rng.randrange(refs)}"
        if op == "cookie":
            op += (
                ":"
                + rng.choice(["Strict", "Lax"])
                + ":"
                + str(rng.randrange(2))
                + ":"
                + rng.choice(["", "127.0.0.1"])
            )
        yield op


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--oracle", default="http://127.0.0.1:9515")
    parser.add_argument("--rust", default="http://127.0.0.1:4444")
    parser.add_argument("--seed", type=int, default=151)
    parser.add_argument("--count", type=int, default=50)
    parser.add_argument("--pack-renderers", metavar="WEBDRIVER_BINARY")
    args = parser.parse_args()
    args.date_differences = 0
    rng = random.Random(args.seed)
    url = fixture(packed=bool(args.pack_renderers))
    coverage = Counter()
    with ExitStack() as stack:
        if args.pack_renderers:
            server = subprocess.Popen(
                [args.pack_renderers, "--pack-renderers", "--sut-origin=" + url],
                env=dict(os.environ, PORT="0"),
                stdout=subprocess.PIPE,
                text=True,
            )
            stack.callback(server.wait)
            stack.callback(server.terminate)
            args.rust = server.stdout.readline().strip()
            assert args.rust
        for n in range(args.count):
            sequence = list(generate(rng, args.pack_renderers))
            failure = compare(args, url, sequence)
            if failure:
                minimal = shrink(args, url, sequence[: failure[0]])
                raise AssertionError(
                    (args.seed, n, minimal, compare(args, url, minimal) or failure)
                )
            coverage.update(op.split(":")[0] for op in ["navigate", *sequence])
    print(
        f"{args.count} sequences, {coverage.total()} steps, seed {args.seed}, ChromeDriver {VERSION}: {args.date_differences} expected Date differences, no other differences",
        coverage,
    )


if __name__ == "__main__":
    main()
