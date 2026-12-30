import json
import sys
import unittest
from threading import Event

import websocket
from selenium import webdriver

endpoint = sys.argv.pop(1)


class BiDi(unittest.TestCase):
    def setUp(self):
        options = webdriver.ChromeOptions()
        options.enable_bidi = True
        self.driver = webdriver.Remote(endpoint, options=options)
        self.addCleanup(lambda: self.driver and self.driver.quit())
        self.url = self.driver.capabilities["webSocketUrl"]
        self.assertEqual(self.url, endpoint.replace("http:", "ws:") + "/session/" + self.driver.session_id)
        self.context = self.driver.current_window_handle

    def connect(self):
        self.ws = websocket.create_connection(self.url, suppress_origin=True, timeout=5)
        self.addCleanup(self.ws.close)
        self.events = []

    def call(self, method, **params):
        self.ws.send(json.dumps(dict(id=1, method=method, params=params)))
        while True:
            msg = json.loads(self.ws.recv())
            if msg["type"] == "event":
                self.events.append(msg)
                continue
            self.assertEqual(msg["type"], "success", msg)
            self.assertEqual(msg["id"], 1)
            return msg["result"]

    def test_selenium(self):
        logged = Event()
        self.driver.script.add_console_message_handler(lambda e: logged.set() if e.text == "hello" else None)
        self.driver.execute_script("console.log('hello')")
        self.assertTrue(logged.wait(5))
        self.assertEqual(self.driver.browsing_context.get_tree()[0].context, self.context)

    def test_security(self):
        for url, opts in [(self.url, {}), (self.url, dict(host="evil.invalid", suppress_origin=True)),
                          (self.url + "bad", dict(suppress_origin=True))]:
            with self.assertRaises(websocket.WebSocketBadStatusException) as raised:
                websocket.create_connection(url, timeout=3, **opts)
            self.assertEqual(raised.exception.status_code, 403)
        self.connect()
        self.call("session.status")
        self.ws.send(json.dumps(dict(id=2, method="script.evaluate", params=dict(
            target=dict(context=self.context), expression="new Promise(()=>{})", awaitPromise=True))))
        self.driver.quit()
        self.driver = None
        self.assertEqual(self.ws.recv_data()[0], websocket.ABNF.OPCODE_CLOSE)
        self.ws.shutdown()
        with self.assertRaises(websocket.WebSocketBadStatusException):
            websocket.create_connection(self.url, timeout=3, suppress_origin=True)

    def test_isolation(self):
        self.connect()
        self.call("session.subscribe", events=["log"])
        with webdriver.Remote(endpoint, options=webdriver.ChromeOptions()) as other:
            url = self.url.replace(self.driver.session_id, other.session_id)
            with self.assertRaises(websocket.WebSocketBadStatusException):
                websocket.create_connection(url, timeout=3, suppress_origin=True)
            other.execute_script("console.log('private')")
            self.ws.send(json.dumps(dict(id=4, method="script.evaluate", params=dict(
                target=dict(context=other.current_window_handle), expression="document.title", awaitPromise=True))))
            error = json.loads(self.ws.recv())
            self.assertEqual(error["error"], "no such window")
            self.assertEqual(error["id"], 4)
            self.assertEqual(len(self.call("browsingContext.getTree")["contexts"]), 1)
            self.assertFalse(self.events)

    def test_commands(self):
        self.connect()
        tab = self.call("browsingContext.create", type="tab")["context"]
        sub = self.call("session.subscribe", events=["log", "network"], contexts=[tab])
        url = "data:text/html,<title>Bidi</title><p>Test</p><script>console.log('ok');throw Error('bad')</script>"
        self.call("browsingContext.navigate", context=tab, url=url, wait="complete")
        node = self.call("browsingContext.locateNodes", context=tab, locator=dict(type="css", value="p"))["nodes"][0]
        self.assertEqual(node["value"]["localName"], "p")
        target = dict(context=tab)
        result = self.call("script.callFunction", target=target, functionDeclaration="n=>n.innerText",
                           arguments=[dict(sharedId=node["sharedId"])], awaitPromise=True)
        self.assertEqual(result["result"], dict(type="string", value="Test"))
        result = self.call("script.evaluate", target=target, expression="Promise.resolve([NaN,42n,null])", awaitPromise=True)
        self.assertEqual(result["result"]["value"], [dict(type="number", value="NaN"), dict(type="bigint", value="42"), dict(type="null")])
        self.assertTrue(self.call("browsingContext.captureScreenshot", context=tab)["data"].startswith("iVBOR"))
        self.call("session.unsubscribe", subscriptions=[sub["subscription"]])
        self.assertEqual({e["method"] for e in self.events}, {"network.beforeRequestSent", "network.responseCompleted", "log.entryAdded"})
        self.assertEqual({e["params"]["type"] for e in self.events if e["method"] == "log.entryAdded"}, {"console", "javascript"})
        self.call("browsingContext.close", context=tab)
        self.assertEqual(self.driver.current_window_handle, self.context)


unittest.main()
