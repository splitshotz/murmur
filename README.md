# Murmur

A small web client for my Instagram DMs. Just messages, nothing else.

The site in `docs/` is static and hosted on GitHub Pages. It talks to a tiny API in `backend/` that runs on my own PC and does the actual Instagram stuff (through instagrapi).

The site and the PC don't talk directly. The site drops requests into a Firebase Realtime Database, `relay.py` on the PC picks them up, runs them against the local API and writes the answer back. That way it works on networks that block random tunnel domains. Database rules only let my one Firebase login read or write anything. (There's also an older Cloudflare tunnel path in `publish_url.py`; the site only falls back to it if `docs/relay.json` is missing.)

The Instagram session never leaves my PC.

## Running the backend

```
cd backend
uv venv -p 3.12 .venv
uv pip install -p .venv/bin/python -r requirements.txt
.venv/bin/python -m playwright install chromium
.venv/bin/python app.py set-passcode 'something long'
# put your Firebase login in ~/.config/murmur/relay.json (apiKey, db, email, password)
cp systemd/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now murmur-api murmur-relay
```

Heads up: this uses Instagram's private app API, which is against their terms. Use it on your own account at your own risk.
