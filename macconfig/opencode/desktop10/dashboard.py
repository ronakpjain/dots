"""Local Desktop 10 dashboard. The live site belongs to the agent, not setup."""

import datetime as dt
import json
import re
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode, urlsplit

import review

STATE = Path.home() / ".local/share/opencode/desktop10"
SITE = STATE / "dashboard"
SOURCE = Path(__file__).resolve().parent
CHAT = SOURCE / "chat.js"
CHOICES = STATE / "dashboard-choices.json"
HOST, PORT = "127.0.0.1", 7810
ORIGIN = f"http://{HOST}:{PORT}"
TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css",
         ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp",
         ".woff2": "font/woff2"}


def api(method, path, body=None, *, page=False):
    args = ["/opt/homebrew/bin/opencode", "api", method, path]
    if body is not None:
        args.extend(["--data", json.dumps(body)])
    result = subprocess.check_output(args, cwd=Path.home(), timeout=5)
    if result:
        response = json.loads(result)
        return response if page else response["data"]


def chat_reply(session, message_id):
    """Return only the dashboard turn's public answer, never the whole session."""
    if any(m["id"] == message_id for m in api("get", session + "/inbox")):
        return {"state": "queued"}

    # The session is shared with scans. Walk backwards, resetting at every
    # turn boundary so a later scan can never become the reply to this prompt.
    cursor = None
    answer = ""
    state = "working"
    for _ in range(6):
        query = {"limit": 32}
        if cursor:
            query["cursor"] = cursor
        page = api("get", session + "/message?" + urlencode(query), page=True)
        for m in page["data"]:
            if m["type"] == "idle":
                state = m["outcome"]
                answer = ""
            elif m["type"] == "assistant" and not answer:
                answer = "\n\n".join(part["text"] for part in m.get("content", [])
                                     if part["type"] == "text").strip()
                # A queued scan can start immediately, without an idle event.
                if answer and m.get("finish") == "stop":
                    state = "succeeded"
            elif m["type"] == "user":
                if m["id"] == message_id:
                    if not m.get("metadata", {}).get("desktop10Chat"):
                        return {"state": "unavailable"}
                    return {"state": state, "answer": answer}
                state, answer = "interrupted", ""
        cursor = page.get("cursor", {}).get("next")
        if not cursor:
            break
    return {"state": "unavailable"}


def instruction_drift():
    sid = (STATE / "session-id").read_text().strip()
    path = f"/api/experimental/session/{sid}/instructions/entries"
    existing = {e["key"]: e["value"] for e in api("get", path)}
    drift = []
    for key, filename in (("desktop10", "desktop10.md"), ("dashboard", "dashboard.md")):
        if existing.get(key) != (SOURCE / filename).read_text().strip():
            drift.append(key)
    return drift


def sync_instructions():
    sid = (STATE / "session-id").read_text().strip()
    path = f"/api/experimental/session/{sid}/instructions/entries"
    existing = {e["key"]: e["value"] for e in api("get", path)}
    updated = []
    for key, filename in (("desktop10", "desktop10.md"), ("dashboard", "dashboard.md")):
        value = (SOURCE / filename).read_text().strip()
        if existing.get(key) != value:
            api("put", f"{path}/{key}", {"value": value})
            updated.append(key)
    return updated


def install():
    SITE.mkdir(mode=0o700, exist_ok=True)
    for file in (SOURCE / "dashboard").iterdir():
        if file.suffix in TYPES:
            try:
                with (SITE / file.name).open("xb") as out:
                    out.write(file.read_bytes())
            except FileExistsError:
                pass
    sync_instructions()
    print(ORIGIN)


def service():
    try:
        sid = (STATE / "session-id").read_text().strip()
        aid = (STATE / "automation-id").read_text().strip()
        session = api("get", f"/api/session/{sid}")
        cycle = api("get", f"/api/experimental/automation/{aid}")
        if cycle["sessionID"] != sid:
            return None
        times = session["time"]
        return {"model": session["model"]["id"], "lastSession": times.get("updated"),
                "busy": times.get("busy", 0) > times.get("idle", 0),
                **{k: cycle.get(k) for k in ("status", "lastRunAt", "nextDueAt",
                                             "lastOutcome", "runCount")}}
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        return None


def activity():
    # Serve only headings. Work log bodies and STATE can contain meeting credentials.
    log = (STATE / "work/WORKLOG.md").read_text()
    rows = re.findall(r"^## (\d{4}-\d\d-\d\d)(?: (\d\d:\d\d) UTC)?[^\n]*? — (.+)$",
                      log, re.MULTILINE)
    return [{"date": f"{date}T{hour}:00Z" if hour else date, "title": title}
            for date, hour, title in reversed(rows[-120:])]


def inbox():
    # Filename timestamps are UTC. Never forward hook payloads to the browser.
    hour = int(time.time() // 3600)
    buckets = [{"start": h * 3600000, "mail": 0, "messages": 0, "other": 0}
               for h in range(hour - 23, hour + 1)]
    cutoff = dt.datetime.fromtimestamp(buckets[0]["start"] / 1000, dt.UTC).strftime("%Y%m%dT%H")
    for path in (STATE / "hooks/processed/inbox").glob("*.json"):
        if path.name < cutoff:
            continue
        try:
            stamp = dt.datetime.strptime(path.name[:11], "%Y%m%dT%H").replace(tzinfo=dt.UTC)
            index = int(stamp.timestamp() // 3600) - hour + 23
            if 0 <= index < 24:
                topic = json.loads(path.read_bytes())["topic"]
                key = {"mail.received": "mail", "message.received": "messages"}.get(topic, "other")
                buckets[index][key] += 1
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return buckets


def watchers():
    watches = json.loads((STATE / "hooks/watches.json").read_bytes())
    return [{"name": name, "checked": w.get("last_checked"), "error": bool(w.get("last_error")),
             "title": w.get("title")} for name, w in watches.items()]


def queue():
    return [{"status": item["status"], "title": item["title"], "date": item["date"],
             "ask": item["ask"]}
            for item in review.entries()]


lock = threading.Lock()
snapshot = None
expires = 0


def live():
    global snapshot, expires
    with lock:
        if time.monotonic() >= expires:
            data = {}
            for name, read in (("activity", activity), ("review", queue), ("watches", watchers),
                               ("events", inbox), ("agent", service)):
                try:
                    data[name] = read()
                except (OSError, ValueError, IndexError, KeyError, TypeError, SystemExit):
                    data[name] = None
            snapshot = json.dumps(data).encode()
            expires = time.monotonic() + 12
        return snapshot


choice_lock = threading.Lock()


def choices():
    return json.loads(CHOICES.read_bytes()) if CHOICES.exists() else {}


def save_choice(key, value):
    # A layout change must never replace Ronak's answers. Update just one
    # field, with an atomic rename so the agent can read during a save.
    with choice_lock:
        saved = choices()
        if value is None:
            saved.pop(key, None)
        else:
            saved[key] = {"value": value, "updated": dt.datetime.now(dt.UTC).isoformat()}
        data = json.dumps(saved, indent=2, allow_nan=False).encode()
        with tempfile.NamedTemporaryFile(dir=CHOICES.parent, delete=False) as tmp:
            path = Path(tmp.name)
            try:
                tmp.write(data)
                tmp.flush()
                path.replace(CHOICES)
            finally:
                path.unlink(missing_ok=True)
        return saved.get(key)


def files():
    if not SITE.is_dir():
        return {}
    return {f.name: f for f in SITE.iterdir() if f.suffix in TYPES and not f.is_symlink()
            and re.fullmatch(r"[\w-]+\.\w+", f.name) and f.is_file()}


def version(site):
    assets = {**site, "chat": CHAT}
    return ",".join(f"{name}:{f.stat().st_mtime_ns}" for name, f in sorted(assets.items()))


# Injected into any HTML document, so a complete rewrite still hot-reloads.
RELOAD = """<script>(() => {
  const version = %s;
  let saves = 0;
  const request = async options => {
    const response = await fetch('/api/choices', options);
    if (!response.ok) throw new Error('Dashboard choices unavailable');
    return response.json();
  };
  window.desktop10 = {
    load: () => request(),
    async save(key, value) {
      saves++;
      try {
        return await request({method:'POST', keepalive:true,
          headers:{'Content-Type':'application/json','X-Desktop10':'choices'},
          body:JSON.stringify({key,value})});
      } finally { saves--; }
    }
  };
  async function check() {
    if (document.hidden) return;
    try {
      const response = await fetch('/version');
      if (response.ok && await response.text() !== version && !saves && !document.body.hasAttribute('data-chat-sending'))
        location.reload();
    } catch {}
  }
  document.addEventListener('visibilitychange', check);
  setInterval(check, 4000);
})();</script><script src="/_desktop10/chat.js" defer></script>"""


class DashboardServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class Dashboard(BaseHTTPRequestHandler):
    def log_request(self, *args):
        pass

    def send_error(self, *args, **kwargs):
        try:
            super().send_error(*args, **kwargs)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        if self.path not in ("/api/chat", "/api/choices"):
            return self.send_error(404)
        if (self.headers.get("Host") != f"{HOST}:{PORT}"
                or self.headers.get("Sec-Fetch-Site") != "same-origin"
                or self.headers.get("X-Desktop10") != self.path.split("/")[-1]
                or self.headers.get("Origin") != ORIGIN):
            return self.send_error(403)
        if self.headers.get_content_type() != "application/json":
            return self.send_error(415)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 24576:
                return self.send_error(413)
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                return self.send_error(400)
            if self.path == "/api/choices":
                key = body.get("key")
                if (not isinstance(key, str) or not re.fullmatch(r"[a-z0-9][a-z0-9:._-]{0,95}", key)
                        or "value" not in body):
                    return self.send_error(400)
                result = save_choice(key, body["value"])
            else:
                session = "/api/session/" + (STATE / "session-id").read_text().strip()
                text = body.get("text")
                if not isinstance(text, str) or not text.strip() or len(text) > 4000:
                    return self.send_error(400)
                prompt = api("post", session + "/prompt", {
                    "text": text.strip(), "delivery": "queue", "metadata": {"desktop10Chat": True}
                })
                result = {"id": prompt["id"], "state": "queued"}
        except (OSError, KeyError, TypeError, subprocess.SubprocessError):
            return self.send_error(503)
        except (ValueError, RecursionError):
            return self.send_error(400)
        self.respond(json.dumps(result).encode(), "application/json")

    def do_GET(self):
        if (self.headers.get("Host") != f"{HOST}:{PORT}"
                or self.headers.get("Origin", ORIGIN) != ORIGIN
                or (self.headers.get("Sec-Fetch-Site") == "cross-site"
                    and self.headers.get("Sec-Fetch-Mode") != "navigate")):
            return self.send_error(403)
        path = urlsplit(self.path).path
        reply = re.fullmatch(r"/api/chat/(msg_[a-zA-Z0-9_-]{1,100})", path)
        try:
            site = files()
            if reply:
                if (self.headers.get("Sec-Fetch-Site") != "same-origin"
                        or self.headers.get("X-Desktop10") != "chat"):
                    return self.send_error(403)
                session = "/api/session/" + (STATE / "session-id").read_text().strip()
                data, mime = json.dumps(chat_reply(session, reply[1])).encode(), "application/json"
            elif path == "/api/choices":
                data, mime = json.dumps(choices()).encode(), "application/json"
            elif path == "/api/live":
                data, mime = live(), "application/json"
            elif path == "/_desktop10/chat.js":
                data, mime = CHAT.read_bytes(), TYPES[".js"]
            elif path == "/version":
                data, mime = version(site).encode(), "text/plain"
            else:
                file = site.get("index.html" if path == "/" else path[1:])
                if not file:
                    return self.send_error(404)
                stamp = version(site)
                data, mime = file.read_bytes(), TYPES[file.suffix]
                if file.suffix == ".html":
                    data += (RELOAD % json.dumps(stamp)).encode()
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            return self.send_error(503)
        self.respond(data, mime)

    def respond(self, data, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime + ("; charset=utf-8" if mime.startswith("text/") else ""))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; "
                         "style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; "
                         "frame-ancestors 'none'; frame-src 'none'; form-action 'none'; object-src 'none'")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass


if __name__ == "__main__":
    if sys.argv[1:] == ["install"]:
        install()
    elif sys.argv[1:] == ["sync-instructions"]:
        updated = sync_instructions()
        print("synced: " + (", ".join(updated) if updated else "already up to date"))
    elif sys.argv[1:] == ["check-instructions"]:
        drift = instruction_drift()
        if drift:
            raise SystemExit("out of sync: " + ", ".join(drift) + " (run: opencode-desktop10 sync)")
        print("instructions: ok")
    elif sys.argv[1:] == ["serve"]:
        DashboardServer((HOST, PORT), Dashboard).serve_forever()
    else:
        raise SystemExit("usage: dashboard.py install|sync-instructions|check-instructions|serve")
