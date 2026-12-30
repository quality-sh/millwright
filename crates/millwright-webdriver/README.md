# Rust WebDriver

Set `CHROME_BIN` to Chrome headless shell and `PORT` to the WebDriver port
(default 4444). With no arguments the server uses a fresh browser context
per session. `--roots=2` distributes sessions across two Chromium processes.
Each root has its own temporary profile for its lifetime. A disconnected
root is replaced when the next session requests its slot.

The listener binds to `127.0.0.1`. Requests must omit `Origin` and send one
`Host` header. The default hosts are `localhost`, `127.0.0.1` and `[::1]`.
Use `--allowed-hosts=grid.example.org,driver.example.org` to allow additional
host names. POST accepts JSON with or without a media type. Commands without
parameters, such as Back, also accept an empty POST.

Request `webSocketUrl: true` in New Session for a session-scoped BiDi
socket. Connect to the returned URL without `Origin`. The session ID in
the URL grants access. Packed mode rejects `webSocketUrl: true`.
Deleting the session closes all its sockets. Each isolated session allows
eight sockets, each with up to 16 commands in flight and 128 subscriptions.
Match replies by command ID. A slow reader can miss events during bursts.
Subscriptions belong to one connection and support `log.entryAdded`,
`network.beforeRequestSent` and `network.responseCompleted`.

The core subset includes `session.status`, `session.subscribe`,
`session.unsubscribe`, top-level browsing context creation, closure,
navigation, tree inspection, screenshots and CSS/XPath lookup. Use a
top-level context ID as `target.context` for `script.evaluate` and
`script.callFunction`. A node's `sharedId` works as a function argument
in its originating document. Named script sandboxes are unsupported.
Run the live Selenium test with:

```sh
uv run --no-project --with selenium==4.36.0 python conformance/webdriver-wpt/bidi.py http://127.0.0.1:4444
```

Set `--download-root=/absolute/directory` to allow clients to select existing
subdirectories with `goog:chromeOptions.prefs["download.default_directory"]`.
The driver rejects parent components and resolves symlinks before checking the
configured root. Without this option clients cannot set a download directory.

In per-session contexts `se:cdp` is a bearer URL for a limited set of page
commands. Keep the full URL private. Connect without an `Origin` header. The
socket binds to the selected page at connection time; a later window switch
does not retarget that socket. Packed mode omits this capability and rejects
custom download paths, proxy settings and insecure certificate overrides.

For a trusted, single-origin application:

```sh
millwright-webdriver --sut-origin=http://127.0.0.1:18080 \
  --asset-cache --pack-renderers --renderer-limit=8
```

The origin above is the bench end of the Galaxy tunnel. The application
and database run on the other VM. Use `--asset-cache` without the last two
options to retain per-session browser contexts. HTTPS uses an ephemeral
loopback certificate pinned in Chromium; the upstream connection uses
normal certificate validation.

Packed mode opens a new window on demand instead of warming tabs that could
steal input focus. It shares a browser context and opts out of site isolation trials.
It is intended for trusted test code. The renderer limit is a per-root
Chromium hint, not a hard PID limit. Session hosts isolate origin storage,
and attached pages allow requests to their session and the script cache.
WebDriver translates navigation and current URL; page JavaScript sees the
synthetic origin. Third-party sign-in, WebSockets, and arbitrary absolute
URLs embedded in application code are outside this mode's scope.

The proxy coalesces anonymous static requests and reuses fresh, explicitly
public or immutable responses subject to HTTP cache policy. It bypasses
cookie-bearing and authorized requests. A previously cached classic script
can be referenced directly from the shared host in subsequent HTML pages.
The proxy does not buffer unbounded responses. Chunked HTML, module
scripts, integrity-protected scripts and scripts with `crossorigin` do not
get shared source URLs.

Run the opt-in browser test with Chrome for Testing `151.0.7922.34`:

```sh
CHROME_BIN=/path/to/chrome-headless-shell \
  cargo test -p millwright-webdriver packed_browser_smoke -- --ignored --nocapture
```

This test uses an in-memory response fixture. It requires an accepted V8
code-cache entry in the trace and tests isolation and root recovery. It is
not a throughput measurement.
