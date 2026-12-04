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
  pendingLogin: null,
  offline: false,
  timers: [],
};

const ICON = {
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  pen: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/></svg>',
  send: '<svg viewBox="0 0 24 24"><path d="M3.4 20.4l17.4-7.5a1 1 0 0 0 0-1.8L3.4 3.6a.7.7 0 0 0-1 .8L4.5 11l9 1-9 1-2.1 6.6a.7.7 0 0 0 1 .8z"/></svg>',
  refresh: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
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

function clearTimers() { S.timers.forEach(clearInterval); S.timers = []; }
function every(ms, fn) { const id = setInterval(() => { if (!document.hidden) fn(); }, ms); S.timers.push(id); }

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
  db.onValue(db.ref(d, ".info/connected"), s => { R.connected = !!s.val(); });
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
  const id = ref.key;
  const resRef = db.ref(d, "res/" + id);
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

async function api(path, opts = {}, retried = false) {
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
      if (r.status === 409) route();
      throw new ApiError(r.status, typeof msg === "string" ? msg : JSON.stringify(msg));
    }
    return r.body;
  }
  return directApi(path, opts, retried);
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
  el.setAttribute(attr, img(u));
}
function imgEl(u, attrs = {}) {
  const el = h("img", { alt: "", loading: "lazy", referrerpolicy: "no-referrer", ...attrs });
  setSrc(el, u);
  return el;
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
  } catch (e) {
    if (!retried && await findBackend()) return directApi(path, opts, true);
    setOffline(true);
    throw new ApiError(0, "Can't reach your computer");
  }
  if (r.status === 530 || r.status === 502 && !r.headers.get("content-type")?.includes("json")) {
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
    if (r.status === 409) { route(); }
    throw new ApiError(r.status, typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return data;
}

function img(u) { if (!u) return null; return u.startsWith("/") ? S.base + u : u; }

function setOffline(v) {
  if (S.offline === v) return;
  S.offline = v;
  const b = document.querySelector(".banner");
  if (b) b.hidden = !v;
}
function banner() {
  return h("div", { class: "banner", hidden: !S.offline },
    h("span", {}, "Can't reach your computer right now."),
    h("button", { onclick: async () => { await findBackend(); route(); } }, "Retry"));
}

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

function mount(...nodes) { clearTimers(); closeMenu(); $app.replaceChildren(...nodes); }

/* ---------- screens ---------- */

function brand() {
  return h("div", { class: "brand" }, h("img", { src: "icon.svg", alt: "" }), h("h1", {}, "Murmur"));
}

function unlockScreen() {
  const inp = h("input", { class: "input", type: "password", autocomplete: "current-password", placeholder: "Passcode", enterkeyhint: "go" });
  const err = h("p", { class: "err" });
  const btn = h("button", { class: "btn" }, "Unlock");
  async function go() {
    const k = inp.value.trim(); if (!k) return;
    btn.disabled = true; err.textContent = "";
    try {
      await api("/api/status", { key: k });
      S.key = k; LS.set("key", k); route();
    } catch (e) {
      err.textContent = e.status === 401 ? "That passcode isn't right." : e.message;
      btn.disabled = false;
    }
  }
  btn.onclick = go;
  inp.onkeydown = e => { if (e.key === "Enter") go(); };
  mount(h("div", { class: "screen" }, banner(), h("div", { class: "center" },
    brand(), h("p", { class: "sub" }, "Enter your passcode to connect to your computer."),
    inp, err, btn)));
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
    if (!useSid) S.pendingLogin = body;
    try { await api("/api/ig/login", { body }); waitLogin(); }
    catch (e) { err.textContent = e.message; btn.disabled = false; }
  }
  btn.onclick = go;
  pass.onkeydown = e => { if (e.key === "Enter") go(); };
  mount(h("div", { class: "screen" }, banner(), h("div", { class: "center" },
    brand(), h("p", { class: "sub" }, "Sign in to Instagram. Your login goes straight to your own computer and stays there."),
    pwBox, sidBox, err, btn, toggle)));
}

function codeScreen(kind, st) {
  const inp = h("input", { class: "input", inputmode: "numeric", autocomplete: "one-time-code", placeholder: "6-digit code", enterkeyhint: "go" });
  const err = h("p", { class: "err" }, st.error || "");
  const btn = h("button", { class: "btn" }, "Confirm");
  async function go() {
    const code = inp.value.trim(); if (!code) return;
    btn.disabled = true; err.textContent = "";
    try {
      if (kind === "2fa") {
        if (!S.pendingLogin) { toast("Enter your password again"); return igLoginScreen({}); }
        await api("/api/ig/login", { body: { ...S.pendingLogin, code } });
      } else {
        await api("/api/ig/challenge", { body: { code } });
      }
      waitLogin();
    } catch (e) { err.textContent = e.message; btn.disabled = false; }
  }
  btn.onclick = go;
  inp.onkeydown = e => { if (e.key === "Enter") go(); };
  mount(h("div", { class: "screen" }, h("div", { class: "center" },
    brand(),
    h("p", { class: "sub" }, kind === "2fa" ? "Enter the code from your authenticator app or text message." : "Instagram sent a security code to your email or phone. Enter it here."),
    inp, err, btn,
    h("button", { class: "link", onclick: () => igLoginScreen({}) }, "Start over"))));
  setTimeout(() => inp.focus(), 50);
}

function waitingScreen(text) {
  mount(h("div", { class: "screen" }, h("div", { class: "center" }, brand(), h("p", { class: "sub" }, text), h("div", { class: "spinner" }))));
}

async function waitLogin() {
  waitingScreen("Signing in…");
  for (let i = 0; i < 120; i++) {
    let st;
    try { st = await api("/api/status"); } catch (e) { await sleep(1500); continue; }
    if (st.login === "ok") { S.pendingLogin = null; location.hash = "#/"; return route(); }
    if (st.login === "need_2fa") return codeScreen("2fa", st);
    if (st.login === "need_challenge_code") return codeScreen("challenge", st);
    if (st.login === "idle") return igLoginScreen(st);
    await sleep(1000);
  }
  igLoginScreen({ error: "That took too long. Try again." });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- inbox ---------- */

function inboxScreen() {
  const list = h("div", { class: "list" });
  const tabs = h("div", { class: "tabs" });
  const boxes = [["primary", "Primary"], ["general", "General"], ["requests", "Requests"]];
  function drawTabs() {
    tabs.replaceChildren(...boxes.map(([k, label]) => h("button", { class: "tab" + (S.box === k ? " on" : ""), onclick: () => { S.box = k; LS.set("box", k); drawTabs(); draw(S.threads[k]); load(); } }, label)));
  }
  function draw(ts) {
    if (!ts) { list.replaceChildren(h("div", { class: "spinner" })); return; }
    if (!ts.length) { list.replaceChildren(h("div", { class: "empty" }, S.box === "requests" ? "No message requests." : "No chats here yet.")); return; }
    list.replaceChildren(...ts.map(t => {
      const p = t.last;
      const prev = p ? (p.mine ? "You: " : (t.group && p.user ? "" : "")) + (p.text || "") : "";
      return h("button", { class: "row" + (t.unread ? " unread" : ""), onclick: () => { location.hash = "#/t/" + t.id; } },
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
      if (S.box === box) draw(r.threads);
    } catch (e) { if (e.status) toast(e.message); }
  }
  drawTabs(); draw(S.threads[S.box]);
  mount(h("div", { class: "screen" },
    h("div", { class: "top" },
      h("h2", {}, "Messages"),
      h("button", { class: "icon-btn", "aria-label": "Refresh", html: ICON.refresh, onclick: () => { load(); } }),
      h("button", { class: "icon-btn", "aria-label": "New message", html: ICON.pen, onclick: () => { location.hash = "#/new"; } }),
      h("button", { class: "icon-btn", "aria-label": "Menu", html: ICON.more, onclick: openMenu })),
    banner(), tabs, list));
  load();
  every(15000, load);
}

/* ---------- menu ---------- */
function closeMenu() { document.querySelector(".menu")?.remove(); }
async function openMenu() {
  let who = "";
  try { const st = await api("/api/status"); who = st.username ? "Signed in as @" + st.username : ""; } catch {}
  const m = h("div", { class: "menu", onclick: e => { if (e.target === m) closeMenu(); } },
    h("div", { class: "sheet" },
      who ? h("div", { class: "who" }, who) : null,
      h("button", { onclick: () => { closeMenu(); location.reload(); } }, "Reload"),
      h("button", { onclick: async () => { LS.del("key"); S.key = null; closeMenu(); if (R.fb) { await R.fb.auth.signOut(R.fb.au).catch(() => {}); R.user = null; } route(); } }, "Lock this device"),
      h("button", { class: "danger", onclick: async () => {
        if (!confirm("Sign out of Instagram on your computer? You'll have to sign in again.")) return;
        closeMenu();
        try { await api("/api/ig/logout", { body: {} }); } catch {}
        S.threads = {}; LS.del("threads"); route();
      } }, "Sign out of Instagram"),
      h("button", { onclick: closeMenu }, "Cancel")));
  document.body.append(m);
}

/* ---------- thread ---------- */

function threadScreen(tid) {
  const cached = Object.values(S.threads).flat().find(t => t && t.id === tid);
  let amount = 30, data = null, lastSig = "", stick = true, seenSent = null;
  const msgs = h("div", { class: "msgs" });
  const head = h("div", { class: "chat-head" });
  const ta = h("textarea", { rows: 1, placeholder: "Message…", enterkeyhint: "send" });
  const sendBtn = h("button", { class: "send", "aria-label": "Send", html: ICON.send, disabled: true });

  function drawHead(t) {
    if (!t) return;
    const sub = t.group ? t.users.length + 1 + " people" : (t.users[0] ? "@" + t.users[0].username : "");
    head.replaceChildren(avatar(t.users, "sm"), h("div", { style: "min-width:0" }, h("div", { class: "name" }, t.title), h("div", { class: "handle" }, sub)));
  }
  drawHead(cached);

  msgs.addEventListener("scroll", () => { stick = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80; });

  function bubbleFor(m) {
    const kids = [];
    let cls = "bubble";
    const onlyEmoji = m.text && /^(\p{Extended_Pictographic}|\p{Emoji_Component}|‍|\s){1,8}$/u.test(m.text) && !/^\d+$/.test(m.text.trim());
    if (m.image || m.video) {
      cls += " media";
      let media;
      if (m.video && !R.cfg) {
        media = h("video", { controls: true, playsinline: true, preload: "none" });
        setSrc(media, m.video); setSrc(media, m.image, "poster");
      } else {
        media = imgEl(m.image || null);
        if (m.video && !m.label) m.label = "Video";
      }
      kids.push(m.link ? h("a", { href: m.link, target: "_blank", rel: "noopener noreferrer" }, media) : media);
      const cap = m.label || m.text;
      if (cap) kids.push(h("div", { class: "cap" }, m.label && m.text ? m.label + " · " + m.text : cap));
    } else if (m.text) {
      if (onlyEmoji) cls += " big";
      kids.push(linkify(m.text));
      if (m.link && !m.text.includes(m.link)) kids.push(h("div", {}, h("a", { href: m.link, target: "_blank", rel: "noopener noreferrer" }, "Open")));
    } else {
      cls += m.type === "like" ? " big" : " label";
      kids.push(m.link ? h("a", { href: m.link, target: "_blank", rel: "noopener noreferrer" }, m.label) : m.label);
    }
    const b = h("div", { class: cls }, ...kids);
    if (m.reactions?.length) b.append(h("span", { class: "react" }, [...new Set(m.reactions)].join("") + (m.reactions.length > 1 ? " " + m.reactions.length : "")));
    return b;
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
      else if (prev && prev.ts && m.ts && new Date(m.ts) - new Date(prev.ts) > 3600e3) nodes.push(h("div", { class: "day" }, clock(d)));
      const next = all[i + 1];
      const lastOfRun = !next || next.mine !== m.mine || next.user !== m.user;
      const firstOfRun = !prev || prev.mine !== m.mine || prev.user !== m.user;
      const u = usersById[m.user];
      const row = h("div", { class: "m" + (m.mine ? " mine" : "") + (firstOfRun ? " gap" : "") + (m._state ? " " + m._state : "") + (m.reactions?.length ? " has-react" : ""), title: clock(d) });
      if (!m.mine) row.append(lastOfRun ? avatar([u], "xs") : h("div", { class: "spacer" }));
      if (data.group && !m.mine && firstOfRun && u) row.prepend();
      row.append(bubbleFor(m));
      if (m._state === "failed") row.onclick = () => retry(m);
      nodes.push(row);
      prev = m;
    });
    const lastMine = [...all].reverse().find(m => m.mine);
    if (lastMine && lastMine._state === "pending") nodes.push(h("div", { class: "status-line" }, "Sending…"));
    else if (lastMine && lastMine._state === "failed") nodes.push(h("div", { class: "status-line" }, "Not sent. Tap to retry."));
    msgs.replaceChildren(...nodes);
    if (stick) msgs.scrollTop = msgs.scrollHeight;
  }

  async function load() {
    try {
      const r = await api(`/api/threads/${tid}?amount=${amount}`);
      const sig = r.messages.map(m => m.id + (m.reactions || []).join("")).join(",");
      data = r; drawHead(r);
      if (sig !== lastSig) { lastSig = sig; draw(); }
      const last = r.messages[r.messages.length - 1];
      if (last && !last.mine && seenSent !== last.id && !document.hidden) {
        seenSent = last.id; api(`/api/threads/${tid}/seen`, { body: {} }).catch(() => {});
        for (const box in S.threads) (S.threads[box] || []).forEach(t => { if (t.id === tid) t.unread = false; });
      }
    } catch (e) { if (e.status) toast(e.message); if (!data) msgs.replaceChildren(h("div", { class: "empty" }, e.message)); }
  }

  async function send(text, existing) {
    const cid = existing?._cid || "c" + Date.now() + Math.random();
    const temp = existing || { id: cid, _cid: cid, mine: true, text, ts: new Date().toISOString(), type: "text", reactions: [] };
    temp._state = "pending";
    (S.pending[tid] ||= {})[cid] = temp;
    stick = true; draw();
    try {
      await api(`/api/threads/${tid}/send`, { body: { text } });
      delete S.pending[tid][cid];
      lastSig = ""; await load();
    } catch (e) {
      temp._state = "failed"; draw(); toast(e.message);
    }
  }
  function retry(m) { send(m.text, m); }

  function fit() { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 140) + "px"; sendBtn.disabled = !ta.value.trim(); }
  ta.addEventListener("input", fit);
  ta.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer:fine)").matches) { e.preventDefault(); submit(); }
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

  mount(h("div", { class: "screen" },
    h("div", { class: "top" },
      h("button", { class: "icon-btn", "aria-label": "Back", html: ICON.back, onclick: () => { history.length > 1 ? history.back() : (location.hash = "#/"); } }),
      head, ...actions),
    banner(), msgs,
    h("div", { class: "composer" }, ta, sendBtn)));
  draw(); load();
  every(4000, load);
  if (matchMedia("(pointer:fine)").matches) ta.focus();
  if (window.visualViewport) {
    const vv = () => { $app.style.height = visualViewport.height + "px"; if (stick) msgs.scrollTop = msgs.scrollHeight; };
    visualViewport.addEventListener("resize", vv);
    S.timers.push(setTimeout(() => {}, 0));
    const off = () => { visualViewport.removeEventListener("resize", vv); $app.style.height = ""; window.removeEventListener("hashchange", off); };
    window.addEventListener("hashchange", off);
  }
}

/* ---------- new message ---------- */

function newScreen() {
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
  mount(h("div", { class: "screen" },
    h("div", { class: "top" },
      h("button", { class: "icon-btn", "aria-label": "Back", html: ICON.back, onclick: () => { location.hash = "#/"; } }),
      h("h2", {}, "New message")),
    banner(), h("div", { class: "search" }, q), list));
  setTimeout(() => q.focus(), 50);
}

function composeNew(u) {
  const ta = h("textarea", { rows: 1, placeholder: "Message @" + u.username + "…" });
  const sendBtn = h("button", { class: "send", "aria-label": "Send", html: ICON.send, disabled: true });
  ta.addEventListener("input", () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, 140) + "px"; sendBtn.disabled = !ta.value.trim(); });
  sendBtn.onclick = async () => {
    const text = ta.value.trim(); if (!text) return;
    sendBtn.disabled = true;
    try {
      const r = await api("/api/new", { body: { user_pk: u.pk, text } });
      location.hash = "#/t/" + r.thread_id;
    } catch (e) { toast(e.message); sendBtn.disabled = false; }
  };
  mount(h("div", { class: "screen" },
    h("div", { class: "top" },
      h("button", { class: "icon-btn", "aria-label": "Back", html: ICON.back, onclick: () => newScreen() }),
      h("div", { class: "chat-head" }, avatar([u], "sm"), h("div", {}, h("div", { class: "name" }, u.name), h("div", { class: "handle" }, "@" + u.username)))),
    banner(), h("div", { class: "msgs" }, h("div", { class: "empty" }, "Say hi to " + u.name + ".")),
    h("div", { class: "composer" }, ta, sendBtn)));
  ta.focus();
}

/* ---------- router ---------- */

let routing = false;
async function route() {
  if (routing) return; routing = true;
  try {
    if (!S.key) return unlockScreen();
    let st;
    if (!S.lastStatus || Date.now() - S.lastStatus > 60000) {
      try { st = await api("/api/status"); S.lastStatus = Date.now(); S.loginOk = st.login === "ok"; }
      catch (e) {
        if (e.status === 401) return unlockScreen();
        if (!S.loginOk) return offlineScreen(e.message);
      }
      if (st && st.login !== "ok") {
        S.lastStatus = 0;
        if (st.login === "working") return waitLogin();
        if (st.login === "need_2fa") return codeScreen("2fa", st);
        if (st.login === "need_challenge_code") return codeScreen("challenge", st);
        return igLoginScreen(st);
      }
    }
    const hash = location.hash.slice(1) || "/";
    const m = hash.match(/^\/t\/(\d+)/);
    if (m) return threadScreen(m[1]);
    if (hash === "/new") return newScreen();
    return inboxScreen();
  } finally { routing = false; }
}

function offlineScreen(msg) {
  mount(h("div", { class: "screen" }, h("div", { class: "center" },
    brand(),
    h("p", { class: "sub" }, "Can't reach your computer. It might be asleep, offline, or restarting the connection."),
    h("p", { class: "note" }, msg),
    h("button", { class: "btn", onclick: async () => { S.base = null; LS.del("base"); await findBackend(); route(); } }, "Try again"))));
}

window.addEventListener("hashchange", () => { S.lastStatus = S.lastStatus || Date.now(); route(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden && S.key) { /* timers resume on their own */ } });

findBackend().finally(route);
})();
