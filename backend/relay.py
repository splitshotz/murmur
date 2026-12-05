import base64
import io
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
from PIL import Image

CONF = json.loads((Path.home() / ".config" / "murmur" / "relay.json").read_text())
DB = CONF["db"].rstrip("/")
LOCAL = "http://127.0.0.1:8817"
KEY = CONF["password"]

http = httpx.Client(timeout=60)
local = httpx.Client(timeout=300)
pool = ThreadPoolExecutor(6)
seen: dict[str, float] = {}
seen_lock = threading.Lock()


class Auth:
    def __init__(self):
        self.token = None
        self.refresh = None
        self.exp = 0
        self.lock = threading.Lock()

    def get(self):
        with self.lock:
            if self.token and time.time() < self.exp - 120:
                return self.token
            if self.refresh:
                r = http.post(
                    f"https://securetoken.googleapis.com/v1/token?key={CONF['apiKey']}",
                    data={"grant_type": "refresh_token", "refresh_token": self.refresh},
                )
                if r.status_code == 200:
                    j = r.json()
                    self.token, self.refresh = j["id_token"], j["refresh_token"]
                    self.exp = time.time() + int(j["expires_in"])
                    return self.token
            r = http.post(
                f"https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={CONF['apiKey']}",
                json={"email": CONF["email"], "password": CONF["password"], "returnSecureToken": True},
            )
            r.raise_for_status()
            j = r.json()
            self.token, self.refresh = j["idToken"], j["refreshToken"]
            self.exp = time.time() + int(j["expiresIn"])
            return self.token


auth = Auth()


def db(method, path, body=None):
    return http.request(method, f"{DB}/{path}.json", params={"auth": auth.get()}, content=None if body is None else json.dumps(body))


def shrink(data: bytes, ctype: str) -> str:
    try:
        im = Image.open(io.BytesIO(data))
        if im.width > 720 or im.height > 720 or len(data) > 180_000:
            im.thumbnail((720, 720))
            out = io.BytesIO()
            im.convert("RGB").save(out, "JPEG", quality=78, optimize=True)
            data, ctype = out.getvalue(), "image/jpeg"
    except Exception:
        pass
    return f"data:{ctype};base64,{base64.b64encode(data).decode()}"


def handle(rid, req):
    try:
        path = str(req.get("p", ""))
        method = str(req.get("m", "GET")).upper()
        body = req.get("b")
        if not path.startswith("/api/") or method not in ("GET", "POST"):
            res = {"s": 400, "b": json.dumps({"detail": "Bad request"})}
        else:
            headers = {"authorization": f"Bearer {KEY}"}
            if body is not None:
                headers["content-type"] = "application/json"
            r = local.request(method, LOCAL + path, headers=headers, content=body if isinstance(body, str) else None)
            ctype = r.headers.get("content-type", "")
            if path.startswith("/api/img") and r.status_code == 200 and not ctype.startswith("application/json"):
                res = {"s": 200, "b": json.dumps({"data": shrink(r.content, ctype or "image/jpeg")})}
            else:
                res = {"s": r.status_code, "b": r.text}
    except Exception as e:
        res = {"s": 502, "b": json.dumps({"detail": f"Relay error: {type(e).__name__}: {e}"})}
    res["t"] = {".sv": "timestamp"}
    try:
        db("PUT", f"res/{rid}", res)
        db("DELETE", f"req/{rid}")
    except Exception as e:
        print("write failed", rid, e, flush=True)


def submit(rid, req):
    if not isinstance(req, dict):
        return
    with seen_lock:
        if rid in seen:
            return
        seen[rid] = time.time()
    pool.submit(handle, rid, req)


def on_event(event, data):
    if event not in ("put", "patch"):
        if event in ("cancel", "auth_revoked"):
            raise ConnectionError(event)
        return
    d = json.loads(data)
    path, val = d.get("path", "/"), d.get("data")
    if path == "/":
        if isinstance(val, dict):
            for rid, req in val.items():
                submit(rid, req)
    else:
        rid = path.strip("/").split("/")[0]
        if val is not None and "/" not in path.strip("/"):
            submit(rid, val)


def janitor():
    while True:
        time.sleep(300)
        try:
            now_ms = time.time() * 1000
            r = db("GET", "res")
            for rid, v in (r.json() or {}).items():
                if not isinstance(v, dict) or now_ms - (v.get("t") or 0) > 300_000:
                    db("DELETE", f"res/{rid}")
            cutoff = time.time() - 3600
            with seen_lock:
                for k in [k for k, t in seen.items() if t < cutoff]:
                    del seen[k]
        except Exception as e:
            print("janitor", e, flush=True)


def listen():
    while True:
        started = time.time()
        try:
            url = f"{DB}/req.json"
            with httpx.stream("GET", url, params={"auth": auth.get()}, headers={"accept": "text/event-stream"}, timeout=httpx.Timeout(10, read=90)) as r:
                r.raise_for_status()
                print("listening", flush=True)
                event = None
                for line in r.iter_lines():
                    if line.startswith("event:"):
                        event = line[6:].strip()
                    elif line.startswith("data:"):
                        on_event(event, line[5:].strip())
                    if time.time() - started > 45 * 60:
                        break
        except Exception as e:
            print("stream ended:", type(e).__name__, e, flush=True)
            time.sleep(3)


if __name__ == "__main__":
    threading.Thread(target=janitor, daemon=True).start()
    listen()
