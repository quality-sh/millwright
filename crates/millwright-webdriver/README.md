# Rust WebDriver

Set `CHROME_BIN` to Chrome headless shell and `PORT` to the WebDriver port
(default 4444). With no arguments the server uses a fresh browser context
per session. `--roots=2` distributes sessions across two Chromium processes.
Each root has its own temporary profile for its lifetime. A disconnected
root is replaced when the next session requests its slot.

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

Packed mode shares a browser context and opts out of site isolation trials.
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
