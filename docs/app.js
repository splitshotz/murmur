(() => {
const $app = document.getElementById("app");
const LS = {
  get: (k, d = null) => { try { const v = localStorage.getItem("murmur." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("murmur." + k, JSON.stringify(v)); } catch {} },
  del: (k) => { try { localStorage.removeItem("murmur." + k); } catch {} },
};

const S = {
  base: LS.get("base"),
  key: LS.get("key"),
  me: null,
  box: LS.get("box", "primary"),
  threads: LS.get("threads", {}),
  pending: {},
  offline: false,
  timers: { list: [], main: [] },
  active: null,
  mainKey: null,
  listMounted: false,
  lastStatus: 0,
  loginOk: false,
};

const EMOJIS = ["❤️", "😂", "😮", "😢", "😡", "👍"];
const norm = e => (e || "").replace(/\ufe0f/g, "");

const ICON = {
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  pen: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/></svg>',
  send: '<svg viewBox="0 0 24 24"><path d="M3.4 20.4l17.4-7.5a1 1 0 0 0 0-1.8L3.4 3.6a.7.7 0 0 0-1 .8L4.5 11l9 1-9 1-2.1 6.6a.7.7 0 0 0 1 .8z"/></svg>',
  refresh: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  reply: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v5"/></svg>',
  smile: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  chat: '<svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z"/></svg>',
};

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}

let toastT;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("on");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 2600);
}

function clearTimers(which) {
  for (const k of which ? [which] : ["list", "main"]) { S.timers[k].forEach(clearInterval); S.timers[k] = []; }
}
function every(which, ms, fn) { S.timers[which].push(setInterval(() => { if (!document.hidden) fn(); }, ms)); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wide = () => matchMedia("(min-width: 900px)").matches;

/* ---------- transport ---------- */

async function findBackend() {
  try {
    const r = await fetch("backend.json?t=" + Date.now(), { cache: "no-store" });
    const j = await r.json();
    if (j.url && j.url !== S.base) { S.base = j.url.replace(/\/$/, ""); LS.set("base", S.base); return true; }
  } catch {}
  return false;
}

class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const FBV = "12.6.0";
const R = { cfg: undefined, fb: null, user: null };
async function relayCfg() {
  if (R.cfg !== undefined) return R.cfg;
  try { const r = await fetch("relay.json?t=" + Date.now(), { cache: "no-store" }); R.cfg = r.ok ? await r.json() : null; }
  catch { R.cfg = null; }
  return R.cfg;
}
async function relayInit() {
  if (R.fb) return R.fb;
  const base = `https://www.gstatic.com/firebasejs/${FBV}/`;
  const [app, auth, db] = await Promise.all([import(base + "firebase-app.js"), import(base + "firebase-auth.js"), import(base + "firebase-database.js")]);
  const a = app.initializeApp(R.cfg.firebase);
  const au = auth.getAuth(a);
  await auth.setPersistence(au, auth.browserLocalPersistence).catch(() => {});
  const d = db.getDatabase(a, R.cfg.firebase.databaseURL);
  R.fb = { auth, db, au, d };
  await new Promise(res => { const off = auth.onAuthStateChanged(au, u => { R.user = u; off(); res(); }); });
  return R.fb;
}
async function relaySignIn(pass) {
  const { auth, au } = await relayInit();
  try {
    const c = await auth.signInWithEmailAndPassword(au, R.cfg.email, pass);
    R.user = c.user;
  } catch (e) {
    const code = e.code || "";
    if (/wrong-password|invalid-credential|invalid-login|user-not-found/.test(code)) throw new ApiError(401, "Wrong passcode");
    if (/too-many-requests/.test(code)) throw new ApiError(429, "Too many tries. Wait a bit.");
    throw new ApiError(0, "Can't reach Firebase (" + (code || e.message) + ")");
  }
}
async function relayCall(path, opts) {
  const { db, d } = await relayInit();
  if (!R.user) {
    if (S.key) await relaySignIn(S.key);
    else throw new ApiError(401, "Locked");
  }
  const ref = db.push(db.ref(d, "req"));
  const resRef = db.ref(d, "res/" + ref.key);
  const timeout = opts.timeout || 30000;
  return new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => { if (done) return; done = true; off(); db.remove(ref).catch(() => {}); reject(new ApiError(0, "Your computer didn't answer")); }, timeout);
    const off = db.onValue(resRef, snap => {
      const v = snap.val(); if (!v || done) return;
      done = true; clearTimeout(t); off(); db.remove(resRef).catch(() => {});
      let body = null; try { body = JSON.parse(v.b); } catch { body = v.b; }
      resolve({ status: v.s, body });
    });
    db.set(ref, { p: path, m: opts.body ? "POST" : (opts.method || "GET"), b: opts.body ? JSON.stringify(opts.body) : null, t: db.serverTimestamp() })
      .catch(e => { if (done) return; done = true; clearTimeout(t); off(); reject(new ApiError(e.code === "PERMISSION_DENIED" ? 401 : 0, e.message)); });
  });
}

async function api(path, opts = {}) {
  if (await relayCfg()) {
    if (opts.key) await relaySignIn(opts.key);
    let r;
    try { r = await relayCall(path, opts); }
    catch (e) {
      if (e.status === 401 && !opts.key) { LS.del("key"); S.key = null; route(); }
      if (!e.status) setOffline(true);
      throw e;
    }
    setOffline(false);
    if (r.status < 200 || r.status >= 300) {
      const msg = (r.body && r.body.detail) || "Error " + r.status;
      if (r.status === 409) { S.loginOk = false; route(); }
      throw new ApiError(r.status, typeof msg === "string" ? msg : JSON.stringify(msg));
    }
    return r.body;
  }
  return directApi(path, opts);
}

async function directApi(path, opts = {}, retried = false) {
  if (!S.base) await findBackend();
  if (!S.base) throw new ApiError(0, "No backend address yet");
  let r;
  try {
    r = await fetch(S.base + path, {
      method: opts.body ? "POST" : (opts.method || "GET"),
      headers: { authorization: "Bearer " + (opts.key || S.key || ""), ...(opts.body ? { "content-type": "application/json" } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    if (!retried && await findBackend()) return directApi(path, opts, true);
    setOffline(true);
    throw new ApiError(0, "Can't reach your computer");
  }
  if (r.status === 530 || (r.status === 502 && !r.headers.get("content-type")?.includes("json"))) {
    if (!retried && await findBackend()) return directApi(path, opts, true);
    setOffline(true);
    throw new ApiError(0, "Can't reach your computer");
  }
  setOffline(false);
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const msg = (data && data.detail) || r.statusText || "Error";
    if (r.status === 401 && !opts.key) { LS.del("key"); S.key = null; route(); }
    if (r.status === 409) { S.loginOk = false; route(); }
    throw new ApiError(r.status, typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return data;
}

const imgCache = new Map();
function relayImg(u) {
  if (!imgCache.has(u)) {
    imgCache.set(u, relayCall(u, { timeout: 45000 }).then(r => (r.status === 200 && r.body && r.body.data) || null).catch(() => { imgCache.delete(u); return null; }));
  }
  return imgCache.get(u);
}
function setSrc(el, u, attr = "src") {
  if (!u) return;
  if (u.startsWith("/") && R.cfg) { relayImg(u).then(d => { if (d) el.setAttribute(attr, d); }); return; }
  el.setAttribute(attr, u.startsWith("/") ? S.base + u : u);
}
function imgEl(u, attrs = {}) {
  const el = h("img", { alt: "", loading: "lazy", referrerpolicy: "no-referrer", ...attrs });
  setSrc(el, u);
  return el;
}

const videoCache = new Map();
function b64ToBytes(s) { const bin = atob(s); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
function loadVideo(key, body, onProgress) {
  if (!videoCache.has(key)) {
    videoCache.set(key, (async () => {
      const meta = await api("/api/video/prepare", { body, timeout: 180000 });
      const parts = new Array(meta.chunks);
      let next = 0, done = 0;
      async function worker() {
        while (next < meta.chunks) {
          const i = next++;
          const r = await api(`/api/video/${meta.id}/${i}`, { timeout: 90000 });
          parts[i] = b64ToBytes(r.data);
          done++; onProgress && onProgress(done, meta.chunks);
        }
      }
      await Promise.all([worker(), worker(), worker()]);
      return URL.createObjectURL(new Blob(parts, { type: meta.mime || "video/mp4" }));
    })().catch(e => { videoCache.delete(key); throw e; }));
  }
  return videoCache.get(key);
}

/* ---------- small pieces ---------- */

const offlineBar = h("div", { class: "banner", hidden: true },
  h("span", {}, "Can't reach your computer right now."),
  h("button", { onclick: async () => { await findBackend(); S.mainKey = null; S.listMounted = false; route(); } }, "Retry"));
document.body.append(offlineBar);
function setOffline(v) { if (S.offline === v) return; S.offline = v; offlineBar.hidden = !v; }

function initials(name) { return (name || "?").trim().split(/\s+/).slice(0, 2).map(s => s[0]).join("").toUpperCase(); }
function avatar(users, size = "") {
  const list = (users || []).filter(Boolean);
  if (list.length > 1) {
    const el = h("div", { class: "av group " + size });
    list.slice(0, 2).forEach(u => el.append(imgEl(u.pic)));
    return el;
  }
  const u = list[0] || {};
  const el = h("div", { class: "av " + size }, initials(u.name || u.username));
  if (u.pic) {
    const i = imgEl(u.pic, { loading: "eager" });
    i.onload = () => { el.textContent = ""; el.append(i); };
  }
  return el;
}

function ago(ts) {
  if (!ts) return "";
  const d = new Date(ts), s = (Date.now() - d) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  if (s < 604800) return Math.floor(s / 86400) + "d";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
function dayLabel(d) {
  const today = new Date(); const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() !== today.getFullYear() ? "numeric" : undefined });
}
function clock(d) { return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); }

function linkify(text) {
  const frag = document.createDocumentFragment();
  const re = /(https?:\/\/[^\s]+)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    frag.append(text.slice(last, m.index));
    frag.append(h("a", { href: m[1], target: "_blank", rel: "noopener noreferrer" }, m[1]));
    last = m.index + m[1].length;
  }
  frag.append(text.slice(last));
  return frag;
}
function snippet(m) {
  if (!m) return "";
  const t = m.text || m.label || (m.image ? "Photo" : "Message");
  return t.length > 90 ? t.slice(0, 90) + "…" : t;
}

function closeMenu() { document.querySelectorAll(".menu, .picker").forEach(e => e.remove()); }
function sheet(...items) {
  closeMenu();
  const m = h("div", { class: "menu", onclick: e => { if (e.target === m) closeMenu(); } }, h("div", { class: "sheet" }, ...items));
  document.body.append(m);
  return m;
}

/* ---------- layout ---------- */

let listPane, mainPane;
function mountFull(...nodes) {
  clearTimers(); closeMenu();
  S.mainKey = null; S.listMounted = false;
  $app.className = "full";
  delete $app.dataset.view;
  $app.replaceChildren(...nodes);
}
function ensureShell() {
  if ($app.classList.contains("shell")) return;
  clearTimers(); closeMenu();
  listPane = h("section", { class: "pane list-pane" });
  mainPane = h("section", { class: "pane main-pane" });
  S.mainKey = null; S.listMounted = false;
  $app.className = "shell";
  $app.replaceChildren(listPane, mainPane);
}
function brand() { return h("div", { class: "brand" }, h("img", { src: "icon.svg", alt: "" }), h("h1", {}, "Murmur")); }

/* ---------- auth screens ---------- */

function unlockScreen() {
  const inp = h("input", { class: "input", type: "password", autocomplete: "current-password", placeholder: "Passcode", enterkeyhint: "go" });
  const err = h("p", { class: "err" });
  const btn = h("button", { class: "btn" }, "Unlock");
  async function go() {
    const k = inp.value.trim(); if (!k) return;
    btn.disabled = true; err.textContent = "";
    try {
      await api("/api/status", { key: k });
      S.key = k; LS.set("key", k); S.lastStatus = 0; route();
    } catch (e) {
      err.textContent = e.status === 401 ? "That passcode isn't right." : e.message;
      btn.disabled = false;
    }
  }
  btn.onclick = go;
  inp.onkeydown = e => { if (e.key === "Enter") go(); };
  mountFull(h("div", { class: "center" }, brand(), h("p", { class: "sub" }, "Enter your passcode to connect to your computer."), inp, err, btn));
  setTimeout(() => inp.focus(), 50);
}

function igLoginScreen(st) {
  const user = h("input", { class: "input", autocomplete: "username", autocapitalize: "none", spellcheck: "false", placeholder: "Instagram username" });
  const pass = h("input", { class: "input", type: "password", autocomplete: "current-password", placeholder: "Password", enterkeyhint: "go" });
  const sid = h("input", { class: "input", autocapitalize: "none", spellcheck: "false", placeholder: "sessionid cookie value" });
  const err = h("p", { class: "err" }, st.error || "");
  const btn = h("button", { class: "btn" }, "Sign in");
  let useSid = false;
  const pwBox = h("div", { class: "field" }, user, pass);
  const sidBox = h("div", { class: "field", hidden: true }, sid, h("p", { class: "note" }, "Copy the sessionid cookie from instagram.com on a browser where you're already signed in."));
  const toggle = h("button", { class: "link", onclick: () => {
    useSid = !useSid; pwBox.hidden = useSid; sidBox.hidden = !useSid;
    toggle.textContent = useSid ? "Use username and password" : "Sign in with a session cookie instead";
  } }, "Sign in with a session cookie instead");
  async function go() {
    err.textContent = ""; btn.disabled = true;
    const body = useSid ? { sessionid: sid.value.trim() } : { username: user.value.trim(), password: pass.value };
    try { await api("/api/ig/login", { body }); waitLogin(); }
    catch (e) { err.textContent = e.message; btn.disabled = false; }
  }
  btn.onclick = go;
  pass.onkeydown = e => { if (e.key === "Enter") go(); };
  mountFull(h("div", { class: "center" },
    brand(), h("p", { class: "sub" }, "Sign in to Instagram. Your login goes straight to your own computer and stays there."),
    pwBox, sidBox, err, btn, toggle));
}

function codeScreen(kind, st) {
  const inp = h("input", { class: "input", inputmode: "numeric", autocomplete: "one-time-code", placeholder: "6-digit code", enterkeyhint: "go" });
  const err = h("p", { class: "err" }, st.error || "");
  const btn = h("button", { class: "btn" }, "Confirm");
  async function go() {
    const code = inp.value.trim(); if (!code) return;
    btn.disabled = true; err.textContent = "";
    try { await api("/api/ig/challenge", { body: { code } }); waitLogin(); }
    catch (e) { err.textContent = e.message; btn.disabled = false; }
  }
  btn.onclick = go;
  inp.onkeydown = e => { if (e.key === "Enter") go(); };
  mountFull(h("div", { class: "center" },
    brand(),
    h("p", { class: "sub" }, kind === "2fa" ? "Enter the code from your authenticator app or text message." : "Instagram sent a security code to your email or phone. Enter it here."),
    inp, err, btn,
    h("button", { class: "link", onclick: () => igLoginScreen({}) }, "Start over")));
  setTimeout(() => inp.focus(), 50);
}

async function waitLogin() {
  const text = h("p", { class: "sub" }, "Signing in… this can take up to a minute.");
  mountFull(h("div", { class: "center" }, brand(), text, h("div", { class: "spinner" })));
  for (let i = 0; i < 400; i++) {
    let st;
    try { st = await api("/api/status"); } catch { await sleep(1500); continue; }
    if (st.login === "ok") { S.loginOk = true; S.lastStatus = Date.now(); location.hash = "#/"; return route(); }
    if (st.login === "need_2fa") return codeScreen("2fa", st);
    if (st.login === "need_challenge_code") return codeScreen("challenge", st);
    if (st.login === "idle") return igLoginScreen(st);
    text.textContent = st.hint || "Signing in… this can take up to a minute.";
    await sleep(1500);
  }
  igLoginScreen({ error: "That took too long. Try again." });
}

function offlineScreen(msg) {
  mountFull(h("div", { class: "center" },
    brand(),
    h("p", { class: "sub" }, "Can't reach your computer. It might be asleep, offline, or restarting."),
    h("p", { class: "note" }, msg),
    h("button", { class: "btn", onclick: async () => { S.base = null; LS.del("base"); await findBackend(); route(); } }, "Try again")));
}

/* ---------- inbox ---------- */

function renderList() {
  S.listMounted = true;
  clearTimers("list");
  const list = h("div", { class: "list" });
  const tabs = h("div", { class: "tabs" });
  const boxes = [["primary", "Primary"], ["general", "General"], ["requests", "Requests"]];
  function drawTabs() {
    tabs.replaceChildren(...boxes.map(([k, label]) => h("button", { class: "tab" + (S.box === k ? " on" : ""), onclick: () => { S.box = k; LS.set("box", k); drawTabs(); draw(); load(); } }, label)));
  }
  function draw() {
    const ts = S.threads[S.box];
    if (!ts) { list.replaceChildren(h("div", { class: "spinner" })); return; }
    if (!ts.length) { list.replaceChildren(h("div", { class: "empty" }, S.box === "requests" ? "No message requests." : "No chats here yet.")); return; }
    list.replaceChildren(...ts.map(t => {
      const p = t.last;
      const prev = p ? (p.mine ? "You: " : "") + (p.text || "") : "";
      return h("button", { class: "row" + (t.unread ? " unread" : "") + (t.id === S.active ? " on" : ""), onclick: () => { location.hash = "#/t/" + t.id; } },
        avatar(t.users),
        h("div", { class: "meta" }, h("div", { class: "name" }, t.title), h("div", { class: "prev" }, prev)),
        h("div", { class: "time" }, ago(p?.ts || t.activity)),
        t.unread ? h("div", { class: "dot" }) : null);
    }));
  }
  async function load() {
    const box = S.box;
    try {
      const r = await api("/api/threads?box=" + box);
      S.me = r.me;
      S.threads[box] = r.threads; LS.set("threads", S.threads);
      if (S.box === box) draw();
    } catch (e) { if (e.status) toast(e.message); }
  }
  S.drawList = draw;
  S.reloadList = load;
  drawTabs(); draw();
  listPane.replaceChildren(
    h("div", { class: "top" },
      h("h2", {}, "Messages"),
      h("button", { class: "icon-btn", "aria-label": "Refresh", title: "Refresh", html: ICON.refresh, onclick: load }),
      h("button", { class: "icon-btn", "aria-label": "New message", title: "New message", html: ICON.pen, onclick: () => { location.hash = "#/new"; } }),
      h("button", { class: "icon-btn", "aria-label": "Menu", title: "Menu", html: ICON.more, onclick: openMenu })),
    tabs, list);
  load();
  every("list", 15000, load);
}

async function openMenu() {
  let who = "";
  try { const st = await api("/api/status"); who = st.username ? "Signed in as @" + st.username : ""; } catch {}
  sheet(
    who ? h("div", { class: "who" }, who) : null,
    h("button", { onclick: () => { closeMenu(); location.reload(); } }, "Reload"),
    h("button", { onclick: async () => { LS.del("key"); S.key = null; closeMenu(); if (R.fb) { await R.fb.auth.signOut(R.fb.au).catch(() => {}); R.user = null; } route(); } }, "Lock this device"),
    h("button", { class: "danger", onclick: async () => {
      if (!confirm("Sign out of Instagram on your computer? You'll have to sign in again.")) return;
      closeMenu();
      try { await api("/api/ig/logout", { body: {} }); } catch {}
      S.threads = {}; LS.del("threads"); S.loginOk = false; route();
    } }, "Sign out of Instagram"),
    h("button", { onclick: closeMenu }, "Cancel"));
}

/* ---------- main pane ---------- */

function renderMain(key) {
  if (key === S.mainKey) return;
  S.mainKey = key;
  clearTimers("main");
  closeMenu();
  if (key.startsWith("t:")) return threadView(key.slice(2));
  if (key === "new") return newView();
  mainPane.replaceChildren(h("div", { class: "placeholder" },
    h("div", { class: "ph-icon", html: ICON.chat }),
    h("h3", {}, "Your messages"),
    h("p", {}, "Pick a chat on the left, or start a new one."),
    h("button", { class: "btn", onclick: () => { location.hash = "#/new"; } }, "New message")));
}

function backBtn() {
  return h("button", { class: "icon-btn back", "aria-label": "Back", html: ICON.back, onclick: () => { location.hash = "#/"; } });
}

function threadView(tid) {
  const cached = Object.values(S.threads).flat().find(t => t && t.id === tid);
  let amount = 30, data = null, lastSig = "", stick = true, seenSent = null, reply = null;
  const videoEls = new Map();
  const msgs = h("div", { class: "msgs" });
  const head = h("div", { class: "chat-head" });
  const ta = h("textarea", { rows: 1, placeholder: "Message…", enterkeyhint: "send" });
  const sendBtn = h("button", { class: "send", "aria-label": "Send", html: ICON.send, disabled: true });
  const replyBar = h("div", { class: "replybar", hidden: true });

  function drawHead(t) {
    if (!t) return;
    const sub = t.group ? t.users.length + 1 + " people" : (t.users[0] ? "@" + t.users[0].username : "");
    head.replaceChildren(avatar(t.users, "sm"), h("div", { style: "min-width:0" }, h("div", { class: "name" }, t.title), h("div", { class: "handle" }, sub)));
  }
  drawHead(cached);
  msgs.addEventListener("scroll", () => { stick = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80; });

  function nameOf(m) {
    if (m.mine) return "You";
    const u = data?.users.find(u => u.pk === m.user);
    return u ? u.name : "them";
  }

  function setReply(m) {
    reply = m;
    if (!m) { replyBar.hidden = true; return; }
    replyBar.replaceChildren(
      h("div", { class: "rb-text" }, h("div", { class: "rb-title" }, "Replying to " + (m.mine ? "yourself" : nameOf(m))), h("div", { class: "rb-snip" }, snippet(m))),
      h("button", { class: "icon-btn", "aria-label": "Cancel reply", html: ICON.x, onclick: () => setReply(null) }));
    replyBar.hidden = false;
    ta.focus();
  }

  function myReaction(m) { return (m.reactions || []).find(r => r.mine)?.e || null; }
  const sameE = (a, b) => !!a && !!b && norm(a) === norm(b);

  async function react(m, emoji) {
    closeMenu();
    const current = myReaction(m);
    const remove = sameE(current, emoji);
    const before = m.reactions || [];
    m.reactions = before.filter(r => !r.mine);
    if (!remove) m.reactions.push({ e: emoji, mine: true });
    lastSig = ""; draw();
    try {
      await api(`/api/threads/${tid}/react`, { body: { item_id: m.id, emoji: remove ? current : emoji, cc: m.cc || null, remove } });
    } catch (e) {
      m.reactions = before; lastSig = ""; draw(); toast(e.message);
    }
  }

  function openActions(m) {
    const row = h("div", { class: "emoji-row" }, ...EMOJIS.map(e => h("button", { class: "emoji" + (sameE(myReaction(m), e) ? " on" : ""), onclick: () => react(m, e) }, e)));
    sheet(row,
      h("button", { onclick: () => { closeMenu(); setReply(m); } }, "Reply"),
      m.text ? h("button", { onclick: () => { closeMenu(); navigator.clipboard?.writeText(m.text).then(() => toast("Copied"), () => {}); } }, "Copy text") : null,
      h("button", { onclick: closeMenu }, "Cancel"));
  }

  function openPicker(m, anchor) {
    closeMenu();
    const p = h("div", { class: "picker" }, ...EMOJIS.map(e => h("button", { class: "emoji" + (sameE(myReaction(m), e) ? " on" : ""), onclick: ev => { ev.stopPropagation(); react(m, e); } }, e)));
    document.body.append(p);
    const r = anchor.getBoundingClientRect();
    const w = p.offsetWidth, hgt = p.offsetHeight;
    p.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + "px";
    p.style.top = Math.max(8, r.top - hgt - 6) + "px";
    setTimeout(() => document.addEventListener("click", function off(ev) { if (!p.contains(ev.target)) { p.remove(); document.removeEventListener("click", off); } }), 0);
  }

  function mediaFor(m) {
    if (videoEls.has(m.id)) return videoEls.get(m.id);
    const playable = m.reel || m.video;
    const wrap = h("div", { class: "media-wrap" + (playable ? " playable" : "") });
    const thumb = m.image ? imgEl(m.image) : h("div", { class: "thumb-ph" });
    wrap.append(thumb);
    if (playable) {
      const prog = h("span", { class: "prog" });
      const btn = h("button", { class: "play", "aria-label": "Play", html: ICON.play });
      const go = async ev => {
        ev.preventDefault(); ev.stopPropagation();
        if (btn.disabled) return;
        btn.disabled = true; wrap.classList.add("busy"); prog.textContent = "Loading…";
        try {
          const key = m.reel ? "reel:" + m.reel : m.video;
          const url = await loadVideo(key, m.reel ? { code: m.reel } : { src: m.video }, (d, n) => { prog.textContent = n > 1 ? `Loading ${Math.round(d / n * 100)}%` : "Loading…"; });
          const v = h("video", { controls: true, playsinline: true, autoplay: true, loop: !!m.reel });
          if (thumb.tagName === "IMG" && thumb.src) v.poster = thumb.src;
          v.src = url;
          wrap.classList.remove("busy");
          wrap.replaceChildren(v);
          v.play().catch(() => {});
        } catch (e) {
          btn.disabled = false; wrap.classList.remove("busy"); prog.textContent = "Couldn't load. Tap to retry."; toast(e.message);
        }
      };
      btn.onclick = go;
      thumb.addEventListener("click", go);
      wrap.append(btn, prog);
      videoEls.set(m.id, wrap);
      return wrap;
    }
    if (m.link) return h("a", { href: m.link, target: "_blank", rel: "noopener noreferrer", class: "media-wrap" }, thumb);
    return wrap;
  }

  function bubbleFor(m) {
    const kids = [];
    let cls = "bubble";
    const onlyEmoji = m.text && /^(\p{Extended_Pictographic}|\p{Emoji_Component}|‍|️|\s){1,8}$/u.test(m.text) && !/^[\d#*\s]+$/.test(m.text);
    if (m.image || m.video || m.reel) {
      cls += " media";
      kids.push(mediaFor(m));
      const capParts = [m.from, m.label, m.text].filter(Boolean);
      const cap = h("div", { class: "cap" }, capParts.join(" · "));
      if (m.link) cap.append(" ", h("a", { href: m.link, target: "_blank", rel: "noopener noreferrer" }, "Open"));
      if (capParts.length || m.link) kids.push(cap);
    } else if (m.text) {
      if (onlyEmoji) cls += " big";
      kids.push(linkify(m.text));
      if (m.link && !m.text.includes(m.link)) kids.push(h("div", {}, h("a", { href: m.link, target: "_blank", rel: "noopener noreferrer" }, "Open")));
    } else {
      cls += m.type === "like" ? " big" : " label";
      kids.push(m.link ? h("a", { href: m.link, target: "_blank", rel: "noopener noreferrer" }, m.label) : m.label);
    }
    return h("div", { class: cls }, ...kids);
  }

  function reactsFor(m) {
    if (!m.reactions?.length) return null;
    const groups = new Map();
    for (const r of m.reactions) { const k = norm(r.e); const g = groups.get(k) || { n: 0, mine: false, e: r.e }; g.n++; g.mine ||= r.mine; groups.set(k, g); }
    return h("div", { class: "reacts" }, ...[...groups.values()].map(g =>
      h("button", { class: "react" + (g.mine ? " mine" : ""), title: g.mine ? "Tap to remove your reaction" : "React with this too", onclick: ev => { ev.stopPropagation(); react(m, g.e); } }, g.e + (g.n > 1 ? " " + g.n : ""))));
  }

  function quoteFor(m) {
    if (!m.reply) return null;
    const q = m.reply;
    const who = m.mine ? (q.mine ? "You replied to yourself" : "You replied to " + (q.name || "them")) : (q.mine ? nameOf(m) + " replied to you" : nameOf(m) + " replied");
    return h("button", { class: "quote", onclick: () => {
      const el = msgs.querySelector(`[data-id="${CSS.escape(q.id || "")}"]`);
      if (el) { el.scrollIntoView({ block: "center", behavior: "smooth" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1200); }
    } }, h("span", { class: "q-who" }, who), h("span", { class: "q-text" }, q.text || "Message"));
  }

  function rowFor(m, firstOfRun, lastOfRun, u) {
    const wrapKids = [];
    if (data.group && !m.mine && firstOfRun) wrapKids.push(h("div", { class: "sender" }, u ? u.name : ""));
    const q = quoteFor(m); if (q) wrapKids.push(q);
    const bubble = bubbleFor(m);
    wrapKids.push(bubble);
    const rx = reactsFor(m); if (rx) wrapKids.push(rx);
    const bw = h("div", { class: "bw" }, ...wrapKids);
    const real = !m._state;
    const acts = real ? h("div", { class: "acts" },
      h("button", { class: "act", "aria-label": "React", title: "React", html: ICON.smile, onclick: ev => { ev.stopPropagation(); openPicker(m, ev.currentTarget); } }),
      h("button", { class: "act", "aria-label": "Reply", title: "Reply", html: ICON.reply, onclick: ev => { ev.stopPropagation(); setReply(m); } })) : null;
    const row = h("div", { class: "m" + (m.mine ? " mine" : "") + (firstOfRun ? " gap" : "") + (m._state ? " " + m._state : ""), "data-id": m.id, title: m.ts ? clock(new Date(m.ts)) : "" });
    if (!m.mine) row.append(lastOfRun ? avatar([u], "xs") : h("div", { class: "spacer" }));
    row.append(bw);
    if (acts) row.append(acts);
    if (m._state === "failed") row.onclick = () => send(m.text, m);
    if (real) {
      bubble.addEventListener("dblclick", ev => { ev.preventDefault(); react(m, "❤️"); });
      bubble.addEventListener("contextmenu", ev => { ev.preventDefault(); openActions(m); });
      let t = null, lastTap = 0;
      bubble.addEventListener("touchstart", () => { t = setTimeout(() => { t = null; navigator.vibrate?.(10); openActions(m); }, 450); }, { passive: true });
      bubble.addEventListener("touchmove", () => { clearTimeout(t); t = null; }, { passive: true });
      bubble.addEventListener("touchend", ev => {
        if (t) { clearTimeout(t); t = null; const now = Date.now(); if (now - lastTap < 300) { ev.preventDefault(); react(m, "❤️"); lastTap = 0; } else lastTap = now; }
      });
    }
    return row;
  }

  function draw() {
    if (!data) { msgs.replaceChildren(h("div", { class: "spinner" })); return; }
    const all = [...data.messages, ...Object.values(S.pending[tid] || {})];
    const usersById = Object.fromEntries(data.users.map(u => [u.pk, u]));
    const nodes = [];
    if (data.messages.length >= amount) nodes.push(h("button", { class: "more", onclick: () => { amount = Math.min(amount + 40, 150); stick = false; const prevH = msgs.scrollHeight; load().then(() => { msgs.scrollTop = msgs.scrollHeight - prevH; }); } }, "Load earlier messages"));
    let lastDay = "", prev = null;
    all.forEach((m, i) => {
      const d = m.ts ? new Date(m.ts) : new Date();
      const dl = dayLabel(d);
      if (dl !== lastDay) { nodes.push(h("div", { class: "day" }, dl + " · " + clock(d))); lastDay = dl; prev = null; }
      else if (prev && prev.ts && m.ts && new Date(m.ts) - new Date(prev.ts) > 3600e3) { nodes.push(h("div", { class: "day" }, clock(d))); prev = null; }
      const next = all[i + 1];
      const lastOfRun = !next || next.mine !== m.mine || next.user !== m.user;
      const firstOfRun = !prev || prev.mine !== m.mine || prev.user !== m.user;
      nodes.push(rowFor(m, firstOfRun, lastOfRun, usersById[m.user]));
      prev = m;
    });
    const lastMine = [...all].reverse().find(m => m.mine);
    if (lastMine && lastMine._state === "pending") nodes.push(h("div", { class: "status-line" }, "Sending…"));
    else if (lastMine && lastMine._state === "failed") nodes.push(h("div", { class: "status-line" }, "Not sent. Tap it to retry."));
    msgs.replaceChildren(...nodes);
    if (stick) msgs.scrollTop = msgs.scrollHeight;
  }

  async function load() {
    try {
      const r = await api(`/api/threads/${tid}?amount=${amount}`);
      if (S.mainKey !== "t:" + tid) return;
      const sig = r.messages.map(m => m.id + (m.reactions || []).map(x => x.e + (x.mine ? "!" : "")).join("")).join(",");
      data = r; drawHead(r);
      if (sig !== lastSig) { lastSig = sig; draw(); }
      const last = r.messages[r.messages.length - 1];
      if (last && !last.mine && seenSent !== last.id && !document.hidden) {
        seenSent = last.id; api(`/api/threads/${tid}/seen`, { body: {} }).catch(() => {});
        let changed = false;
        for (const box in S.threads) (S.threads[box] || []).forEach(t => { if (t.id === tid && t.unread) { t.unread = false; changed = true; } });
        if (changed) S.drawList && S.drawList();
      }
    } catch (e) { if (e.status) toast(e.message); if (!data) msgs.replaceChildren(h("div", { class: "empty" }, e.message)); }
  }

  async function send(text, existing) {
    const cid = existing?._cid || "c" + Date.now() + Math.random();
    const rep = existing ? existing._reply : reply;
    const temp = existing || { id: cid, _cid: cid, _reply: rep, mine: true, text, ts: new Date().toISOString(), type: "text", reactions: [],
      reply: rep ? { id: rep.id, mine: rep.mine, name: nameOf(rep), text: snippet(rep) } : null };
    temp._state = "pending";
    (S.pending[tid] ||= {})[cid] = temp;
    if (!existing) setReply(null);
    stick = true; draw();
    try {
      await api(`/api/threads/${tid}/send`, { body: { text, reply_to: rep ? rep.id : null, reply_cc: rep ? rep.cc || null : null } });
      delete S.pending[tid][cid];
      lastSig = ""; await load();
      S.reloadList && S.reloadList();
    } catch (e) {
      temp._state = "failed"; draw(); toast(e.message);
    }
  }

  function fit() { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 160) + "px"; sendBtn.disabled = !ta.value.trim(); }
  ta.addEventListener("input", fit);
  ta.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer:fine)").matches) { e.preventDefault(); submit(); }
    if (e.key === "Escape" && reply) setReply(null);
  });
  function submit() {
    const text = ta.value.trim(); if (!text) return;
    ta.value = ""; fit(); ta.focus();
    send(text);
  }
  sendBtn.onclick = submit;
  sendBtn.addEventListener("mousedown", e => e.preventDefault());

  const actions = [];
  if (cached?.pending || S.box === "requests") {
    actions.push(h("button", { class: "tab on", style: "margin-left:auto", onclick: async () => {
      try { await api(`/api/threads/${tid}/approve`, { body: {} }); toast("Request accepted"); } catch (e) { toast(e.message); }
    } }, "Accept"));
  }

  mainPane.replaceChildren(
    h("div", { class: "top" }, backBtn(), head, ...actions),
    msgs,
    h("div", { class: "composer-wrap" }, replyBar, h("div", { class: "composer" }, ta, sendBtn)));
  draw(); load();
  every("main", 4000, load);
  if (matchMedia("(pointer:fine)").matches) ta.focus();
}

function newView() {
  const q = h("input", { class: "input", placeholder: "Search people", autocapitalize: "none", spellcheck: "false", enterkeyhint: "search" });
  const list = h("div", { class: "list" });
  let timer, seq = 0;
  q.addEventListener("input", () => {
    clearTimeout(timer);
    const v = q.value.trim();
    if (!v) { list.replaceChildren(); return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      list.replaceChildren(h("div", { class: "spinner" }));
      try {
        const r = await api("/api/search?q=" + encodeURIComponent(v));
        if (my !== seq) return;
        if (!r.users.length) return list.replaceChildren(h("div", { class: "empty" }, "No one found."));
        list.replaceChildren(...r.users.map(u => h("button", { class: "row", onclick: () => startWith(u) },
          avatar([u], "sm"),
          h("div", { class: "meta" }, h("div", { class: "name" }, u.name), h("div", { class: "prev" }, "@" + u.username)))));
      } catch (e) { list.replaceChildren(h("div", { class: "empty" }, e.message)); }
    }, 350);
  });
  function startWith(u) {
    const existing = Object.values(S.threads).flat().find(t => t && !t.group && t.users[0]?.pk === u.pk);
    if (existing) { location.hash = "#/t/" + existing.id; return; }
    composeNew(u);
  }
  mainPane.replaceChildren(
    h("div", { class: "top" }, backBtn(), h("h2", {}, "New message")),
    h("div", { class: "search" }, q), list);
  setTimeout(() => q.focus(), 50);
}

function composeNew(u) {
  const ta = h("textarea", { rows: 1, placeholder: "Message @" + u.username + "…" });
  const sendBtn = h("button", { class: "send", "aria-label": "Send", html: ICON.send, disabled: true });
  ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 160) + "px"; sendBtn.disabled = !ta.value.trim(); });
  sendBtn.onclick = async () => {
    const text = ta.value.trim(); if (!text) return;
    sendBtn.disabled = true;
    try {
      const r = await api("/api/new", { body: { user_pk: u.pk, text } });
      S.reloadList && S.reloadList();
      location.hash = "#/t/" + r.thread_id;
    } catch (e) { toast(e.message); sendBtn.disabled = false; }
  };
  mainPane.replaceChildren(
    h("div", { class: "top" }, h("button", { class: "icon-btn", "aria-label": "Back", html: ICON.back, onclick: () => { S.mainKey = null; renderMain("new"); } }),
      h("div", { class: "chat-head" }, avatar([u], "sm"), h("div", {}, h("div", { class: "name" }, u.name), h("div", { class: "handle" }, "@" + u.username)))),
    h("div", { class: "msgs" }, h("div", { class: "empty" }, "Say hi to " + u.name + ".")),
    h("div", { class: "composer-wrap" }, h("div", { class: "composer" }, ta, sendBtn)));
  ta.focus();
}

/* ---------- router ---------- */

let routing = false, routeAgain = false;
async function route() {
  if (routing) { routeAgain = true; return; }
  routing = true;
  try {
    if (!S.key) return unlockScreen();
    if (!S.loginOk || Date.now() - S.lastStatus > 60000) {
      let st;
      try { st = await api("/api/status"); S.lastStatus = Date.now(); S.loginOk = st.login === "ok"; }
      catch (e) {
        if (e.status === 401) return unlockScreen();
        if (!S.loginOk) return offlineScreen(e.message);
      }
      if (st && st.login !== "ok") {
        if (st.login === "working") return waitLogin();
        if (st.login === "need_2fa") return codeScreen("2fa", st);
        if (st.login === "need_challenge_code") return codeScreen("challenge", st);
        return igLoginScreen(st);
      }
    }
    ensureShell();
    const hash = location.hash.slice(1) || "/";
    const m = hash.match(/^\/t\/(\d+)/);
    S.active = m ? m[1] : null;
    $app.dataset.view = m || hash === "/new" ? "main" : "list";
    if (!S.listMounted) renderList(); else S.drawList && S.drawList();
    renderMain(m ? "t:" + m[1] : hash === "/new" ? "new" : "none");
  } finally {
    routing = false;
    if (routeAgain) { routeAgain = false; route(); }
  }
}

window.addEventListener("hashchange", route);
window.addEventListener("keydown", e => { if (e.key === "Escape") closeMenu(); });

findBackend().finally(route);
})();
