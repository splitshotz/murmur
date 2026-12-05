import hashlib
import hmac
import json
import math
import os
import re
import secrets
import subprocess
import threading
import time
from datetime import timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from urllib.parse import urlparse

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from instagrapi import Client
from instagrapi.exceptions import (
    BadPassword,
    ChallengeRequired,
    LoginRequired,
    TwoFactorRequired,
)
from pydantic import BaseModel

CONF_DIR = Path(os.environ.get("MURMUR_HOME", Path.home() / ".config" / "murmur"))
CONF_DIR.mkdir(parents=True, exist_ok=True)
os.chmod(CONF_DIR, 0o700)
CONF_FILE = CONF_DIR / "config.json"
SESSION_FILE = CONF_DIR / "ig_session.json"

ALLOWED_ORIGINS = [
    "https://splitshotz.github.io",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
]
IMG_HOSTS = ("cdninstagram.com", "fbcdn.net")


def load_conf():
    if CONF_FILE.exists():
        return json.loads(CONF_FILE.read_text())
    return {}


def save_conf(c):
    CONF_FILE.write_text(json.dumps(c, indent=2))
    os.chmod(CONF_FILE, 0o600)


conf = load_conf()
if "secret" not in conf:
    conf["secret"] = secrets.token_hex(32)
    save_conf(conf)
SECRET = bytes.fromhex(conf["secret"])


def hash_pass(p: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", p.encode(), bytes.fromhex(salt), 200_000).hex()


def set_passcode(p: str):
    salt = secrets.token_hex(16)
    conf["pass_salt"] = salt
    conf["pass_hash"] = hash_pass(p, salt)
    save_conf(conf)


fails: dict[str, list[float]] = {}
fail_lock = threading.Lock()


def client_ip(req: Request) -> str:
    return req.headers.get("cf-connecting-ip") or (req.client.host if req.client else "?")


def require_key(req: Request):
    ip = client_ip(req)
    now = time.time()
    with fail_lock:
        recent = [t for t in fails.get(ip, []) if now - t < 900]
        fails[ip] = recent
        if len(recent) >= 8:
            raise HTTPException(429, "Too many wrong passcodes. Try again in 15 minutes.")
    auth = req.headers.get("authorization", "")
    key = auth[7:] if auth.lower().startswith("bearer ") else ""
    ok = False
    if key and "pass_hash" in conf:
        ok = hmac.compare_digest(hash_pass(key, conf["pass_salt"]), conf["pass_hash"])
    if not ok:
        with fail_lock:
            fails.setdefault(ip, []).append(now)
        raise HTTPException(401, "Wrong passcode")


cl = Client()
cl.set_locale("en_US")
cl.set_country("US")
cl.set_timezone_offset(-6 * 3600)
ig_lock = threading.RLock()
login = {"state": "idle", "error": None, "username": None, "hint": None}
challenge_code = {"event": threading.Event(), "code": None}


def challenge_handler(username, choice=None):
    login["state"] = "need_challenge_code"
    login["error"] = None
    challenge_code["event"].clear()
    if not challenge_code["event"].wait(600):
        raise RuntimeError("Timed out waiting for the security code")
    return challenge_code["code"]


cl.challenge_code_handler = challenge_handler


def logged_in() -> bool:
    return bool(cl.user_id) and login["state"] == "ok"


def restore_session():
    if not SESSION_FILE.exists():
        return
    try:
        with ig_lock:
            cl.load_settings(SESSION_FILE)
            cl.get_timeline_feed()
            login["state"] = "ok"
            login["username"] = cl.username or conf.get("ig_username")
    except Exception as e:
        login["state"] = "idle"
        login["error"] = f"Saved session expired, sign in again ({type(e).__name__})"


def persist_session():
    cl.dump_settings(SESSION_FILE)
    os.chmod(SESSION_FILE, 0o600)


def wait_for_code(kind):
    login["state"] = "need_2fa" if kind == "2fa" else "need_challenge_code"
    login["error"] = None
    challenge_code["event"].clear()
    if not challenge_code["event"].wait(600):
        raise RuntimeError("Timed out waiting for the code")
    login["state"] = "working"
    return challenge_code["code"]


def set_hint(text):
    login["hint"] = text


def finish_session(sessionid):
    with ig_lock:
        cl.login_by_sessionid(sessionid.strip())
        persist_session()
        info = cl.account_info()
        login["username"] = info.username
        conf["ig_username"] = info.username
        save_conf(conf)


def do_login(username: str, password: str, code: str, sessionid: str):
    login.update(state="working", error=None, hint=None)
    try:
        if sessionid:
            finish_session(sessionid)
        else:
            from weblogin import browser_login

            sid = browser_login(username.strip(), password, wait_for_code, set_hint)
            login["hint"] = None
            finish_session(sid)
        login["state"] = "ok"
    except BadPassword:
        login.update(state="idle", error="Instagram said the password is wrong.")
    except Exception as e:
        login.update(state="idle", error=f"{type(e).__name__}: {e}")
    finally:
        login["hint"] = None


def ig(fn, *a, **kw):
    if not logged_in():
        raise HTTPException(409, "Instagram not signed in")
    with ig_lock:
        try:
            return fn(*a, **kw)
        except LoginRequired:
            login.update(state="idle", error="Instagram logged this session out. Sign in again.")
            raise HTTPException(409, "Instagram not signed in")
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(502, f"{type(e).__name__}: {e}")


def sign_img(url: Optional[str]) -> Optional[str]:
    if not url:
        return None
    url = str(url)
    host = urlparse(url).hostname or ""
    if not host.endswith(IMG_HOSTS):
        return url
    sig = hmac.new(SECRET, url.encode(), hashlib.sha256).hexdigest()[:32]
    from urllib.parse import quote

    return f"/api/img?u={quote(url, safe='')}&s={sig}"


def iso(dt):
    if not dt:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def user_out(u):
    return {
        "pk": str(u.pk),
        "username": u.username,
        "name": u.full_name or u.username,
        "pic": sign_img(u.profile_pic_url),
        "verified": bool(getattr(u, "is_verified", False)),
    }


def pick(obj, *names):
    for n in names:
        v = obj.get(n) if isinstance(obj, dict) else getattr(obj, n, None)
        if v:
            return v
    return None


def best_image(media):
    if not media:
        return None
    url = pick(media, "thumbnail_url")
    if url:
        return url
    cands = pick(media, "image_versions2")
    if isinstance(cands, dict):
        lst = cands.get("candidates") or []
        if lst:
            return lst[0].get("url")
    resources = pick(media, "resources")
    if resources:
        return best_image(resources[0])
    return None


REEL_RE = re.compile(r"instagram\.com/(?:reels?|p|tv)/([A-Za-z0-9_-]+)")

LABELS = {
    "like": "❤️",
    "media_share": "Shared a post",
    "clip": "Reel",
    "felix_share": "Shared a video",
    "story_share": "Shared a story",
    "reel_share": "Replied to a story",
    "voice_media": "Voice message",
    "animated_media": "GIF",
    "xma_share": "Shared something",
    "generic_xma": "Shared something",
    "xma_media_share": "Shared a post",
    "xma_clip": "Reel",
    "xma_story_share": "Shared a story",
    "raven_media": "Photo or video",
    "action_log": "Activity",
    "video_call_event": "Video chat",
    "placeholder": "Message not supported here",
}


def msg_out(m):
    t = m.item_type or "text"
    out = {
        "id": str(m.id),
        "user": str(m.user_id) if m.user_id else None,
        "ts": iso(m.timestamp),
        "mine": bool(m.is_sent_by_viewer) or (cl.user_id and str(m.user_id) == str(cl.user_id)),
        "type": t,
        "text": m.text,
        "image": None,
        "video": None,
        "link": None,
        "label": None,
        "reactions": [],
    }
    try:
        if t == "media" and m.media:
            out["image"] = sign_img(best_image(m.media))
            vurl = pick(m.media, "video_url")
            if vurl:
                out["video"] = sign_img(vurl)
        elif t in ("media_share", "clip", "felix_share", "story_share"):
            src = m.media_share or m.clip or m.felix_share or m.story_share
            if isinstance(src, dict):
                src = src.get("media") or src.get("clip") or src.get("video") or src
            out["image"] = sign_img(best_image(src))
            code = pick(src, "code")
            if code:
                out["link"] = f"https://www.instagram.com/{'reel' if t == 'clip' else 'p'}/{code}/"
            cap = pick(src, "caption_text")
            if cap and not out["text"]:
                out["text"] = cap[:200]
        elif t == "link" and m.link:
            out["link"] = pick(m.link, "link_url") or pick(m.link.get("link_context", {}) if isinstance(m.link, dict) else {}, "link_url")
            if not out["text"]:
                out["text"] = pick(m.link, "text") or out["link"]
        elif t == "animated_media" and m.animated_media:
            imgs = m.animated_media.get("images", {}) if isinstance(m.animated_media, dict) else {}
            out["image"] = sign_img((imgs.get("fixed_height") or {}).get("url"))
        elif t in ("xma_share", "generic_xma", "xma_media_share", "xma_clip", "xma_story_share") or t.startswith("xma"):
            x = m.xma_share or m.generic_xma
            if isinstance(x, list) and x:
                x = x[0]
            if x:
                out["image"] = sign_img(pick(x, "preview_url", "header_icon_url"))
                out["link"] = str(pick(x, "target_url", "video_url") or "") or None
                owner = pick(x, "header_title_text")
                if owner:
                    out["from"] = "@" + str(owner).lstrip("@")
                title = pick(x, "title", "title_text")
                if title and not out["text"]:
                    out["text"] = str(title)[:200]
        elif t == "reel_share" and m.reel_share:
            rs = m.reel_share
            if not out["text"]:
                out["text"] = pick(rs, "text")
            out["image"] = sign_img(best_image(pick(rs, "media")))
    except Exception:
        pass
    if not out["text"] and not out["image"]:
        out["label"] = LABELS.get(t, t.replace("_", " ").capitalize())
    elif t != "text" and t in LABELS and not out["text"]:
        out["label"] = LABELS[t]
    out["cc"] = m.client_context or None
    me = str(cl.user_id)
    reacts = []
    r = m.reactions
    if r is not None:
        rd = r if isinstance(r, dict) else r.model_dump()
        for e in rd.get("emojis") or []:
            if e.get("emoji"):
                reacts.append({"e": e["emoji"], "mine": str(e.get("sender_id")) == me})
        if not reacts:
            for lk in rd.get("likes") or []:
                reacts.append({"e": "❤️", "mine": str((lk or {}).get("sender_id")) == me})
    out["reactions"] = reacts
    if m.reply:
        rp = m.reply
        try:
            rtxt = rp.text or LABELS.get(rp.item_type or "", "") or ("Photo" if rp.media else "Message")
        except Exception:
            rtxt = "Message"
        out["reply"] = {
            "id": str(rp.id) if rp.id else None,
            "mine": bool(rp.is_sent_by_viewer) or str(rp.user_id) == me,
            "text": (rtxt or "")[:140],
        }
    link = out.get("link") or ""
    rm = REEL_RE.search(link)
    if rm and (t in ("clip", "xma_clip", "felix_share") or "/reel/" in link or "/reels/" in link):
        out["reel"] = rm.group(1)
    return out


def thread_out(t):
    me = str(cl.user_id)
    users = [user_out(u) for u in t.users]
    title = t.thread_title or ", ".join(u["name"] for u in users) or "Chat"
    last = t.messages[0] if t.messages else None
    unread = False
    if last and not (last.is_sent_by_viewer or str(last.user_id) == me):
        seen = (t.last_seen_at or {}).get(me) or (t.last_seen_at or {}).get(int(me)) if t.last_seen_at else None
        if isinstance(seen, dict):
            unread = str(seen.get("item_id")) != str(last.id)
        if t.read_state == 1:
            unread = True
    preview = None
    if last:
        lo = msg_out(last)
        preview = {"text": lo["text"] or lo["label"] or "", "mine": lo["mine"], "ts": lo["ts"]}
    return {
        "id": str(t.id),
        "title": title,
        "users": users,
        "group": bool(t.is_group),
        "pending": bool(t.pending),
        "last": preview,
        "activity": iso(t.last_activity_at),
        "unread": unread,
        "muted": bool(t.muted),
    }


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["authorization", "content-type"],
    max_age=86400,
)


@app.on_event("startup")
def startup():
    threading.Thread(target=restore_session, daemon=True).start()
    threading.Thread(target=clean_videos, daemon=True).start()


@app.get("/api/ping")
def ping():
    return {"ok": True, "app": "murmur"}


@app.get("/api/status", dependencies=[Depends(require_key)])
def status():
    return {"login": login["state"], "error": login["error"], "username": login["username"], "hint": login.get("hint")}


class LoginBody(BaseModel):
    username: str = ""
    password: str = ""
    code: str = ""
    sessionid: str = ""


@app.post("/api/ig/login", dependencies=[Depends(require_key)])
def ig_login(b: LoginBody):
    if login["state"] in ("need_2fa", "need_challenge_code") and b.code:
        challenge_code["code"] = b.code.strip()
        login["state"] = "working"
        challenge_code["event"].set()
        time.sleep(0.3)
        return status()
    if login["state"] == "working":
        return status()
    if not b.sessionid and not (b.username and b.password):
        raise HTTPException(400, "Username and password needed")
    threading.Thread(target=do_login, args=(b.username, b.password, b.code, b.sessionid), daemon=True).start()
    time.sleep(0.3)
    return status()


class CodeBody(BaseModel):
    code: str


@app.post("/api/ig/challenge", dependencies=[Depends(require_key)])
def ig_challenge(b: CodeBody):
    if login["state"] not in ("need_challenge_code", "need_2fa"):
        raise HTTPException(400, "No code is being asked for right now")
    challenge_code["code"] = b.code.strip()
    login["state"] = "working"
    challenge_code["event"].set()
    return status()


@app.post("/api/ig/logout", dependencies=[Depends(require_key)])
def ig_logout():
    with ig_lock:
        try:
            cl.logout()
        except Exception:
            pass
        cl.user_id = None
        SESSION_FILE.unlink(missing_ok=True)
    login.update(state="idle", error=None, username=None)
    return status()


@app.get("/api/me", dependencies=[Depends(require_key)])
def me():
    info = ig(cl.account_info)
    return {"pk": str(info.pk), "username": info.username, "name": info.full_name, "pic": sign_img(info.profile_pic_url)}


@app.get("/api/threads", dependencies=[Depends(require_key)])
def threads(box: str = "primary", amount: int = 30):
    amount = max(1, min(amount, 80))
    if box == "requests":
        ts = ig(cl.direct_pending_inbox, amount)
    elif box == "general":
        ts = ig(cl.direct_threads, amount, box="general", thread_message_limit=1)
    elif box == "all":
        ts = ig(cl.direct_threads, amount, thread_message_limit=1)
    else:
        ts = ig(cl.direct_threads, amount, box="primary", thread_message_limit=1)
    return {"me": str(cl.user_id), "threads": [thread_out(t) for t in ts]}


@app.get("/api/threads/{tid}", dependencies=[Depends(require_key)])
def thread(tid: str, amount: int = 30):
    amount = max(1, min(amount, 150))
    t = ig(cl.direct_thread, int(tid), amount)
    out = thread_out(t)
    out["messages"] = [msg_out(m) for m in reversed(t.messages)]
    out["me"] = str(cl.user_id)
    return out


class SendBody(BaseModel):
    text: str
    reply_to: Optional[str] = None
    reply_cc: Optional[str] = None


@app.post("/api/threads/{tid}/send", dependencies=[Depends(require_key)])
def send(tid: str, b: SendBody):
    text = b.text.strip()
    if not text:
        raise HTTPException(400, "Empty message")
    reply = SimpleNamespace(id=b.reply_to, client_context=b.reply_cc or "") if b.reply_to else None
    m = ig(cl.direct_send, text, thread_ids=[int(tid)], reply_to_message=reply)
    return msg_out(m)


class ReactBody(BaseModel):
    item_id: str
    emoji: str = "❤️"
    cc: Optional[str] = None
    remove: bool = False


@app.post("/api/threads/{tid}/react", dependencies=[Depends(require_key)])
def react(tid: str, b: ReactBody):
    fn = cl.direct_delete_reaction if b.remove else cl.direct_send_reaction
    ok = ig(fn, int(tid), int(b.item_id), b.emoji, client_context=b.cc or None)
    return {"ok": bool(ok)}


@app.post("/api/threads/{tid}/seen", dependencies=[Depends(require_key)])
def seen(tid: str):
    ig(cl.direct_send_seen, int(tid))
    return {"ok": True}


@app.post("/api/threads/{tid}/approve", dependencies=[Depends(require_key)])
def approve(tid: str):
    ig(cl.private_request, f"direct_v2/threads/{int(tid)}/approve/", data={})
    return {"ok": True}


@app.get("/api/search", dependencies=[Depends(require_key)])
def search(q: str):
    q = q.strip().lstrip("@")
    if not q:
        return {"users": []}
    users = ig(cl.search_users, q)
    return {"users": [user_out(u) for u in users[:20]]}


class NewBody(BaseModel):
    user_pk: str
    text: str


@app.post("/api/new", dependencies=[Depends(require_key)])
def new_chat(b: NewBody):
    text = b.text.strip()
    if not text:
        raise HTTPException(400, "Empty message")
    m = ig(cl.direct_send, text, user_ids=[int(b.user_pk)])
    return {"thread_id": str(m.thread_id), "message": msg_out(m)}


img_client = httpx.Client(timeout=20, follow_redirects=True, headers={"user-agent": "Mozilla/5.0"})


@app.get("/api/img")
def img(u: str, s: str):
    good = hmac.new(SECRET, u.encode(), hashlib.sha256).hexdigest()[:32]
    if not hmac.compare_digest(good, s):
        raise HTTPException(403)
    host = urlparse(u).hostname or ""
    if not host.endswith(IMG_HOSTS):
        raise HTTPException(403)
    r = img_client.get(u)
    if r.status_code != 200:
        raise HTTPException(r.status_code)
    return Response(
        r.content,
        media_type=r.headers.get("content-type", "application/octet-stream"),
        headers={"cache-control": "private, max-age=86400"},
    )


VID_DIR = Path.home() / ".cache" / "murmur" / "video"
VID_DIR.mkdir(parents=True, exist_ok=True)
CHUNK = 700_000
vid_locks: dict[str, threading.Lock] = {}
vid_locks_guard = threading.Lock()


def clean_videos():
    cutoff = time.time() - 2 * 86400
    for f in VID_DIR.glob("*"):
        try:
            if f.stat().st_mtime < cutoff:
                f.unlink()
        except Exception:
            pass


def video_url_for_code(code: str) -> str:
    pk = ig(cl.media_pk_from_code, code)
    info = ig(cl.media_info, pk)
    if info.video_url:
        return str(info.video_url)
    for r in info.resources or []:
        if r.video_url:
            return str(r.video_url)
    raise HTTPException(404, "That post doesn't have a video")


class VideoBody(BaseModel):
    code: Optional[str] = None
    src: Optional[str] = None


@app.post("/api/video/prepare", dependencies=[Depends(require_key)])
def video_prepare(b: VideoBody):
    if b.code:
        if not re.fullmatch(r"[A-Za-z0-9_-]{5,64}", b.code):
            raise HTTPException(400, "Bad code")
        key = "code:" + b.code
    elif b.src:
        from urllib.parse import parse_qs

        q = parse_qs(urlparse(b.src).query)
        u, sig = (q.get("u") or [""])[0], (q.get("s") or [""])[0]
        good = hmac.new(SECRET, u.encode(), hashlib.sha256).hexdigest()[:32]
        if not u or not hmac.compare_digest(good, sig):
            raise HTTPException(403)
        key = "src:" + u
    else:
        raise HTTPException(400, "Nothing to play")
    vid = hashlib.sha1(key.encode()).hexdigest()[:24]
    out = VID_DIR / f"{vid}.mp4"
    with vid_locks_guard:
        lock = vid_locks.setdefault(vid, threading.Lock())
    with lock:
        if not out.exists():
            url = video_url_for_code(b.code) if b.code else key[4:]
            raw = VID_DIR / f"{vid}.src"
            with img_client.stream("GET", url) as r:
                if r.status_code != 200:
                    raise HTTPException(502, f"Couldn't download the video ({r.status_code})")
                with open(raw, "wb") as f:
                    for chunk in r.iter_bytes():
                        f.write(chunk)
            tmp = VID_DIR / f"{vid}.tmp.mp4"
            p = subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", str(raw),
                 "-vf", "scale='min(540,iw)':-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
                 "-maxrate", "1100k", "-bufsize", "2200k", "-pix_fmt", "yuv420p",
                 "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-movflags", "+faststart", str(tmp)],
                capture_output=True, text=True, timeout=240,
            )
            raw.unlink(missing_ok=True)
            if p.returncode != 0:
                tmp.unlink(missing_ok=True)
                raise HTTPException(500, "Couldn't convert the video: " + p.stderr[-300:])
            tmp.rename(out)
    size = out.stat().st_size
    return {"id": vid, "size": size, "chunks": max(1, math.ceil(size / CHUNK)), "mime": "video/mp4"}


@app.get("/api/video/{vid}/{n}", dependencies=[Depends(require_key)])
def video_chunk(vid: str, n: int):
    if not re.fullmatch(r"[0-9a-f]{24}", vid):
        raise HTTPException(400)
    f = VID_DIR / f"{vid}.mp4"
    if not f.exists():
        raise HTTPException(404, "Video expired, tap play again")
    with open(f, "rb") as fh:
        fh.seek(n * CHUNK)
        data = fh.read(CHUNK)
    import base64

    return {"data": base64.b64encode(data).decode()}


if __name__ == "__main__":
    import sys

    if len(sys.argv) > 2 and sys.argv[1] == "set-passcode":
        set_passcode(sys.argv[2])
        print("passcode set")
