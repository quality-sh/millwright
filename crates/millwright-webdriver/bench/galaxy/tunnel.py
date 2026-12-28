"""Require a distinct authenticated SUT boot and a live remote HTTP path."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import select
import subprocess as sp
import time
import urllib.request

URL = "http://127.0.0.1:18080"
out = Path("results").resolve()


def check_status():
    for name in ("http.log", "ssh.log"):
        path = out / name
        if path.exists() and re.search(r"^429 |status(?: code)?[=: ]+429|429 Too Many Requests",
                                       path.read_text(), re.M | re.I):
            raise RuntimeError("HTTP 429 in " + name)


def stat(proc):
    print("stat", file=proc.stdin, flush=True)
    if not select.select([proc.stdout], [], [], 30)[0]:
        raise TimeoutError("SUT meter did not respond")
    data = json.loads(proc.stdout.readline())
    if data["boot"] != (out / "peer-boot").read_text().strip() or data["boot"] == (out / "boot").read_text().strip():
        raise RuntimeError("SUT identity mismatch")
    return data


@contextmanager
def connect():
    if os.environ["ROLE"] != "bench":
        raise RuntimeError("Only the bench VM can launch the suite")
    host = Path("peer/url").read_text().splitlines()[0].removeprefix("https://")
    if not re.fullmatch(r"[a-z0-9-]+\.trycloudflare\.com", host):
        raise ValueError("invalid handoff")
    known = out / "known_hosts"
    known.write_text(host + " " + Path("peer/id.pub").read_text())
    command = ["ssh", "-T", "-i", os.environ["RUNNER_TEMP"] + "/id",
               "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "IdentitiesOnly=yes", "-o", f"UserKnownHostsFile={known}",
               "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=15",
               "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
               "-o", "ProxyCommand=/tmp/cloudflared access ssh --hostname %h",
               "-L", "127.0.0.1:18088:127.0.0.1:8088", "runner@" + host]
    with (out / "ssh.log").open("a") as log:
        for attempt in range(12):
            proc = sp.Popen(command, stdin=sp.PIPE, stdout=sp.PIPE, text=True, stderr=log)
            try:
                print("Peer:", stat(proc), flush=True)
                break
            except (BrokenPipeError, json.JSONDecodeError, TimeoutError):
                proc.kill()
                proc.wait()
                check_status()
                time.sleep(4)
        else:
            raise RuntimeError("Authenticated Cloudflare tunnel unavailable")

    config = out / "nginx.conf"
    config.write_text(f"""
daemon off;
pid {out}/nginx.pid;
error_log {out}/nginx.log;
events {{ worker_connections 8192; }}
http {{
  log_format status '$status $upstream_status $request_method $uri $body_bytes_sent $request_time';
  access_log {out}/http.log status;
  client_body_temp_path {out}/body;
  proxy_temp_path {out}/proxy;
  fastcgi_temp_path {out}/fastcgi;
  uwsgi_temp_path {out}/uwsgi;
  scgi_temp_path {out}/scgi;
  client_max_body_size 100m;
  upstream sut {{ server 127.0.0.1:18088; keepalive 512; }}
  server {{
    listen 127.0.0.1:18080;
    location / {{
      proxy_http_version 1.1;
      proxy_set_header Host $http_host;
      proxy_set_header Connection "";
      proxy_buffering off;
      proxy_read_timeout 300s;
      proxy_pass http://sut;
    }}
  }}
}}
""")
    proxy = None
    try:
        proxy = sp.Popen(["/usr/sbin/nginx", "-e", "stderr", "-c", config])
        for _ in range(50):
            if proxy.poll() is not None:
                raise RuntimeError("status logger failed")
            try:
                with urllib.request.urlopen(URL + "/api/version", timeout=20) as reply:
                    version = json.load(reply)
                    print("Remote Galaxy", reply.status, version, flush=True)
                    assert "version_major" in version
                break
            except urllib.error.HTTPError:
                raise
            except urllib.error.URLError:
                time.sleep(.2)
        else:
            raise RuntimeError("Galaxy API preflight failed")
        with urllib.request.urlopen(URL + "/", timeout=30) as r:
            assert b"Galaxy" in r.read()
        check_status()
        yield lambda: stat(proc)
    finally:
        if proxy:
            proxy.terminate()
            proxy.wait()
        if proc.poll() is None:
            print("stop", file=proc.stdin, flush=True)
            proc.wait(timeout=30)
        check_status()
