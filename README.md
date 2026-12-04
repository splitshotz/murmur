# Murmur

A small web client for my Instagram DMs. Just messages, nothing else.

The site in `docs/` is static and hosted on GitHub Pages. It talks to a tiny API in `backend/` that runs on my own PC and does the actual Instagram stuff (through instagrapi). A Cloudflare quick tunnel makes the API reachable, and `publish_url.py` updates `docs/backend.json` whenever the tunnel address changes so the site always knows where to look.

Everything is behind a passcode, and the Instagram session never leaves my PC.

## Running the backend

```
cd backend
uv venv -p 3.12 .venv
uv pip install -p .venv/bin/python -r requirements.txt
.venv/bin/python app.py set-passcode 'something long'
cp systemd/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now murmur-api murmur-tunnel murmur-publish
```

Heads up: this uses Instagram's private app API, which is against their terms. Use it on your own account at your own risk.
