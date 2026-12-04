import base64
import json
import re
import subprocess
import time
from pathlib import Path

REPO = "splitshotz/murmur"
PATH = "docs/backend.json"
STATE = Path.home() / ".config" / "murmur" / "published_url"
URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")


def current_url():
    out = subprocess.run(
        ["journalctl", "--user", "-u", "murmur-tunnel", "-n", "400", "-o", "cat", "--no-pager"],
        capture_output=True, text=True,
    ).stdout
    found = [u for u in URL_RE.findall(out) if not u.startswith("https://api.")]
    return found[-1] if found else None


def alive(url):
    r = subprocess.run(["curl", "-s", "-m", "8", "-o", "/dev/null", "-w", "%{http_code}", url + "/api/ping"], capture_output=True, text=True)
    return r.stdout.strip() == "200"


def publish(url):
    meta = json.loads(subprocess.run(["gh", "api", f"repos/{REPO}/contents/{PATH}"], capture_output=True, text=True, check=True).stdout)
    body = json.dumps({"url": url}) + "\n"
    subprocess.run(
        ["gh", "api", "-X", "PUT", f"repos/{REPO}/contents/{PATH}",
         "-f", "message=Update backend address",
         "-f", "content=" + base64.b64encode(body.encode()).decode(),
         "-f", "sha=" + meta["sha"]],
        capture_output=True, text=True, check=True,
    )


while True:
    try:
        url = current_url()
        last = STATE.read_text().strip() if STATE.exists() else ""
        if url and url != last and alive(url):
            publish(url)
            STATE.write_text(url)
            print("published", url, flush=True)
    except Exception as e:
        print("publish failed:", e, flush=True)
    time.sleep(20)
