"""Local Desktop 10 dashboard. The live site belongs to the agent, not setup."""

import datetime as dt
import json
import re
import subprocess
import sys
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


def install():
    SITE.mkdir(mode=0o700, exist_ok=True)
    for file in (SOURCE / "dashboard").iterdir():
        if file.suffix in TYPES:
            try:
                with (SITE / file.name).open("xb") as out:
                    out.write(file.read_bytes())
            except FileExistsError:
                pass
    sid = (STATE / "session-id").read_text().strip()
    path = f"/api/experimental/session/{sid}/instructions/entries"
    instructions = (SOURCE / "dashboard.md").read_text().strip()
    if not any(e["key"] == "dashboard" and e["value"] == instructions
               for e in api("get", path)):
        api("put", path + "/dashboard", {"value": instructions})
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
    lines = review.INDEX.read_text().splitlines()
    return [{"status": item["status"], "title": item["title"], "date": item["date"],
             "ask": lines[item["line"]].split("](", 1)[-1].partition("|")[2].strip(" |")}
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


def files():
    return {f.name: f for f in SITE.iterdir() if f.suffix in TYPES and not f.is_symlink()
            and re.fullmatch(r"[\w-]+\.\w+", f.name) and f.is_file()}


def version(site):
    assets = {**site, "chat": CHAT}
    return ",".join(f"{name}:{f.stat().st_mtime_ns}" for name, f in sorted(assets.items()))


# Injected into any HTML document, so a complete rewrite still hot-reloads.
RELOAD = """<script>(() => {
  const version = %s;
  async function check() {
    if (document.hidden) return;
    try {
      const response = await fetch('/version');
      if (response.ok && await response.text() !== version && !document.body.hasAttribute('data-chat-sending'))
        location.reload();
    } catch {}
  }
  document.addEventListener('visibilitychange', check);
  setInterval(check, 4000);
})();</script><script src="/_desktop10/chat.js" defer></script>"""


class Dashboard(BaseHTTPRequestHandler):
    def log_request(self, *args):
        pass

    def chat(self, message_id=None):
        if (self.headers.get("Host") != f"{HOST}:{PORT}"
                or self.headers.get("Sec-Fetch-Site") != "same-origin"
                or self.headers.get("X-Desktop10") != "chat"
                or (not message_id and self.headers.get("Origin") != ORIGIN)):
            return self.send_error(403)
        try:
            session = "/api/session/" + (STATE / "session-id").read_text().strip()
            if message_id:
                result = chat_reply(session, message_id)
            else:
                if self.headers.get_content_type() != "application/json":
                    return self.send_error(415)
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 24576:
                    return self.send_error(413)
                body = json.loads(self.rfile.read(size))
                text = body.get("text") if isinstance(body, dict) else None
                if not isinstance(text, str) or not text.strip() or len(text) > 4000:
                    return self.send_error(400)
                prompt = api("post", session + "/prompt", {
                    "text": text.strip(), "delivery": "queue", "metadata": {"desktop10Chat": True}
                })
                result = {"id": prompt["id"], "state": "queued"}
        except (OSError, KeyError, TypeError, subprocess.SubprocessError):
            return self.send_error(503)
        except ValueError:
            return self.send_error(400)
        self.respond(json.dumps(result).encode(), "application/json")

    def do_POST(self):
        if self.path != "/api/chat":
            return self.send_error(404)
        self.chat()

    def do_GET(self):
        if (self.headers.get("Host") != f"{HOST}:{PORT}"
                or self.headers.get("Origin", ORIGIN) != ORIGIN
                or self.headers.get("Sec-Fetch-Site") == "cross-site"
                and self.headers.get("Sec-Fetch-Mode") != "navigate"):
            return self.send_error(403)
        path = urlsplit(self.path).path
        reply = re.fullmatch(r"/api/chat/(msg_[a-zA-Z0-9_-]{1,100})", path)
        if reply:
            return self.chat(reply[1])
        try:
            site = files()
            if path == "/api/live":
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
        except OSError:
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
        self.wfile.write(data)


if __name__ == "__main__":
    if sys.argv[1:] == ["install"]:
        install()
    elif sys.argv[1:] == ["serve"]:
        ThreadingHTTPServer((HOST, PORT), Dashboard).serve_forever()
    else:
        raise SystemExit("usage: dashboard.py install|serve")
