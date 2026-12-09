/* The Floor: static live view. Reads a private ntfy topic from location.hash ONLY (never stored in plaintext).
   History: GET https://ntfy.sh/<topic>/json?poll=1&since=12h   Live: EventSource https://ntfy.sh/<topic>/sse  */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;
  const NTFY = "https://ntfy.sh/";
  const ROOM_ORDER = ["desk", "research", "coffee", "lounge"];
  const STATES = ["working", "waiting", "error", "resting"];
  const ROOM_LABEL = { desk: "Desks", research: "Research corner", coffee: "Coffee bar", lounge: "Lounge" };
  const ROSTER = [["executive", "Executive"], ["feasibility-bot", "Feasibility Bot"], ["grok-bot", "Grok Bot"], ["artist", "Artist"]];
  const KNOWN_AVATARS = new Set(ROSTER.map((r) => r[0]));
  const STALE_S = 20 * 60, UNKNOWN_S = 2 * 3600, MAX_EVENTS = 200, TICK_MS = 10000;
  const STAGE = { w: 1920, h: 1080 };
  const DOOR = [960, 1010], AISLE = [960, 630];
  const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  const AGENT_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
  const AGENT_WEB = "https://cursor.com/grok-bot/link/v1/agent?id=";

  // ---- topic: fragment only -------------------------------------------------
  let topic = decodeURIComponent((location.hash || "").replace(/^#/, "")).trim();
  if (!/^[A-Za-z0-9._-]{6,200}$/.test(topic)) topic = "";
  const TOPIC_RE = /^[A-Za-z0-9._-]{6,200}$/;
  // remember a valid topic on this device so a later load without the #fragment still opens the live view
  const TOPIC_KEY = "floor-topic";
  if (topic) {
    try { localStorage.setItem(TOPIC_KEY, topic); } catch (e) {}
  } else if (!(location.hash || "").replace(/^#/, "").trim()) {
    let saved = "";
    try { saved = (localStorage.getItem(TOPIC_KEY) || "").trim(); } catch (e) {}
    if (TOPIC_RE.test(saved)) {
      topic = saved;
      try { history.replaceState(null, "", location.pathname + location.search + "#" + encodeURIComponent(topic)); } catch (e) {}
    }
  }
  if (!topic) {
    $("gate").hidden = false; document.title = "The Floor";
    // gate form: accepts the full private link or just the fragment. The value only ever goes into location.hash;
    // it is not stored, cached or logged anywhere else.
    const form = $("gateform"), inp = $("gatelink"), err = $("gateerr");
    const parse = (raw) => {
      let v = String(raw || "").trim();
      const i = v.lastIndexOf("#");
      if (i >= 0) v = v.slice(i + 1).trim();
      try { v = decodeURIComponent(v); } catch (e) {}
      v = v.trim();
      return TOPIC_RE.test(v) ? v : "";
    };
    if (form) form.addEventListener("submit", (e) => {
      e.preventDefault();
      const t = parse(inp.value);
      if (!t) { err.hidden = false; inp.setAttribute("aria-invalid", "true"); return; }
      err.hidden = true; inp.removeAttribute("aria-invalid");
      inp.value = "";
      location.hash = t;          // fragment only: never sent to the server
      location.reload();          // start the live view with the new fragment
    });
    if (inp) inp.addEventListener("input", () => { err.hidden = true; inp.removeAttribute("aria-invalid"); });
    return;
  }
  $("app").hidden = false;

  // ---- theme ----------------------------------------------------------------
  const stage = $("stage"), wrap = $("stagewrap");
  let night = localStorage.getItem("floor-night") === "1";
  function applyTheme() {
    root.dataset.theme = night ? "night" : "day";
    stage.classList.toggle("floor--night", night);
    $("night").setAttribute("aria-pressed", night);
    $("night").innerHTML = `<span class="ico">${night ? "☀" : "☾"}</span> ${night ? "Day mode" : "Night mode"}`;
    const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = "#0a0f1a";
  }
  $("night").onclick = () => { night = !night; localStorage.setItem("floor-night", night ? "1" : "0"); applyTheme(); };
  $("menu").onclick = () => { const o = document.body.classList.toggle("drawer"); $("menu").setAttribute("aria-expanded", o); };
  $("stagewrap").addEventListener("click", (e) => {
    if (!e.target.closest(".av")) closeBotCard();
    document.body.classList.remove("drawer"); $("menu").setAttribute("aria-expanded", false);
  });

  // ---- open bots in Grok Bot (grokbot://agent/…, web handoff on phones) ----------
  let agentMap = Object.fromEntries(ROSTER.map(([slug]) => [slug, ""]));
  let agentMapKey = null;
  let selectedSlug = null;

  function parseAgentId(raw) {
    let v = String(raw || "").trim();
    if (!v) return "";
    if (AGENT_ID_RE.test(v)) return v;
    const hash = v.lastIndexOf("#");
    if (hash >= 0) v = v.slice(hash + 1).trim();
    if (AGENT_ID_RE.test(v)) return v;
    try {
      const u = new URL(v.includes("://") ? v : `https://${v}`);
      if (u.protocol === "grokbot:") {
        const fromQ = u.searchParams.get("id");
        if (fromQ && AGENT_ID_RE.test(fromQ)) return fromQ;
        const tail = u.pathname.split("/").filter(Boolean).pop() || "";
        return AGENT_ID_RE.test(tail) ? tail : "";
      }
      const host = u.hostname.replace(/^www\./, "");
      if (u.protocol !== "https:" || host !== "x.ai") return "";
      const parts = u.pathname.split("/").filter(Boolean);
      if (parts[0] === "bot" && parts[1] === "agent" && AGENT_ID_RE.test(parts[2] || "")) return parts[2];
      if (parts[0] === "bot" && parts[1] && parts[1] !== "plugin" && parts[1] !== "agent" && AGENT_ID_RE.test(parts[1])) return parts[1];
    } catch (e) {}
    return "";
  }
  function agentId(slug) {
    const fromMsg = bots.get(slug)?.agent_id;
    if (fromMsg) return fromMsg;
    return agentMap[slug] || "";
  }
  function saveAgentMap() {
    if (!agentMapKey) return;
    try { localStorage.setItem(agentMapKey, JSON.stringify(agentMap)); } catch (e) {}
  }
  function loadAgentMap() {
    if (!agentMapKey) return;
    try {
      const o = JSON.parse(localStorage.getItem(agentMapKey) || "null");
      if (o && typeof o === "object") ROSTER.forEach(([slug]) => { if (typeof o[slug] === "string" && AGENT_ID_RE.test(o[slug])) agentMap[slug] = o[slug]; });
    } catch (e) {}
  }
  function setAgentId(slug, id) {
    if (!ROSTER.some(([s]) => s === slug) || !AGENT_ID_RE.test(id)) return false;
    agentMap[slug] = id;
    saveAgentMap();
    const b = bots.get(slug);
    if (b) b.agent_id = id;
    return true;
  }
  function agentAppUrl(id) { return `grokbot://agent/${encodeURIComponent(id)}`; }
  function agentWebUrl(id) { return AGENT_WEB + encodeURIComponent(id); }
  function openInGrokBot(id) {
    if (!AGENT_ID_RE.test(id)) return;
    const web = agentWebUrl(id);
    if (phone()) { location.href = web; return; }
    let fell = false;
    const fallback = () => { if (fell) return; fell = true; location.href = web; };
    const t = setTimeout(fallback, 900);
    const done = () => { clearTimeout(t); };
    window.addEventListener("blur", done, { once: true });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") done(); }, { once: true });
    location.href = agentAppUrl(id);
  }

  const botcard = $("botcard"), botcardOpen = $("botcard-open"), botcardForm = $("botcard-form"), botcardIdInp = $("botcard-id"), botcardLinkErr = $("botcard-link-err");
  function viewForSlug(slug) {
    const b = bots.get(slug);
    return b ? view_(b, Date.now()) : null;
  }
  function renderBotCard() {
    if (!selectedSlug || !botcard) return;
    const b = viewForSlug(selectedSlug);
    if (!b) { closeBotCard(); return; }
    const id = agentId(selectedSlug);
    $("botcard-name").textContent = b.name;
    $("botcard-meta").textContent = ROOM_LABEL[b.room];
    $("botcard-state").textContent = b.nosignal ? "no signal yet" : b.state === "waiting"
      ? `waiting${b.waiting_on ? " on " + b.waiting_on : ""}`
      : b.effective === "stale" ? `stale · ${fmtAge(b.age_s)} ago` : b.effective;
    $("botcard-state").className = "botcard-state" + (b.glow ? " glow" : "") + (b.state === "error" ? " error" : "");
    $("botcard-task").textContent = b.task || (b.nosignal ? "No status from this bot yet." : "…");
    $("botcard-av").innerHTML = `<img src="assets/avatar-${KNOWN_AVATARS.has(selectedSlug) ? selectedSlug : "template"}${b.effective === "stale" || b.effective === "unknown" ? "-stale" : ""}.svg?v=6" alt="">`;
    const waitingYou = b.state === "waiting" && (b.glow || b.waiting_on === "christopher");
    if (id) {
      botcardOpen.hidden = false;
      botcardOpen.textContent = waitingYou ? "Answer in Grok Bot" : "Open in Grok Bot";
      botcardOpen.href = agentWebUrl(id);
      botcardOpen.onclick = (e) => { e.preventDefault(); openInGrokBot(id); };
    } else {
      botcardOpen.hidden = true;
      botcardOpen.onclick = null;
    }
    if (botcardIdInp) botcardIdInp.value = id || "";
    if (botcardLinkErr) botcardLinkErr.hidden = true;
    botcard.hidden = false;
    document.body.classList.add("bot-open");
    avatars.forEach((a, slug) => { a.el.classList.toggle("picked", slug === selectedSlug); a.el.setAttribute("aria-pressed", slug === selectedSlug ? "true" : "false"); });
    $("botlist")?.querySelectorAll("li[data-slug]").forEach((li) => { li.classList.toggle("picked", li.dataset.slug === selectedSlug); });
  }
  function selectBot(slug) {
    if (!ROSTER.some(([s]) => s === slug)) return;
    selectedSlug = selectedSlug === slug ? null : slug;
    if (selectedSlug) renderBotCard();
    else closeBotCard();
  }
  function closeBotCard() {
    selectedSlug = null;
    if (botcard) botcard.hidden = true;
    document.body.classList.remove("bot-open");
    avatars.forEach((a) => { a.el.classList.remove("picked"); a.el.setAttribute("aria-pressed", "false"); });
    $("botlist")?.querySelectorAll("li.picked").forEach((li) => li.classList.remove("picked"));
  }
  $("botcard-close")?.addEventListener("click", closeBotCard);
  botcardForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    const id = parseAgentId(botcardIdInp.value);
    if (!selectedSlug || !id) { if (botcardLinkErr) botcardLinkErr.hidden = false; return; }
    setAgentId(selectedSlug, id);
    if (botcardLinkErr) botcardLinkErr.hidden = true;
    botcardIdInp.value = id;
    renderBotCard();
  });
  botcardIdInp?.addEventListener("input", () => { if (botcardLinkErr) botcardLinkErr.hidden = true; });

  // ---- stage scaling: ONE transform scales the whole stage (+ phone zoom/pan) -------------------------
  const wide = () => matchMedia("(min-width: 900px)").matches;
  const phone = () => matchMedia("(max-width: 480px)").matches;
  const view = () => wide() ? { x: 110, y: 20, w: 1700, h: 1050 } : { x: 170, y: 40, w: 1580, h: 1010 };
  const ART_H = 77;               // visible avatar art height in stage units (avatar box is 128)
  const PHONE_AVATAR_PX = 42;     // phones: avatars should read at least ~40px
  let scale = 1, inv = 1;
  let fitScale = 1, zoom = 1, panX = 0, panY = 0, tx = 0, ty = 0, phoneInit = false, suppressTap = false;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function maxZoom() { return phone() ? 3 : 1; }
  function clampPan() {
    const V = view(), W = wrap.clientWidth, H = wrap.clientHeight, s = fitScale * zoom;
    const cx = (W - V.w * s) / 2, cy = (H - V.h * s) / 2;
    panX = V.w * s > W ? clamp(panX, W - V.w * s - cx, -cx) : 0;
    panY = V.h * s > H ? clamp(panY, H - V.h * s - cy, -cy) : 0;
  }
  function applyTransform() {
    const V = view(), s = fitScale * zoom;
    clampPan();
    tx = (wrap.clientWidth - V.w * s) / 2 - V.x * s + panX;
    ty = (wrap.clientHeight - V.h * s) / 2 - V.y * s + panY;
    stage.style.transform = `translate(${tx}px,${ty}px) scale(${s})`;
    scale = s;
    // text stays readable on a phone: bubbles and name tags are counter-scaled (their anchor stays on the avatar)
    inv = Math.max(1, Math.min(3.4, 10 / (17 * s)));
    stage.style.setProperty("--inv", inv.toFixed(3));
  }
  function fit() {
    const V = view();
    if (phone()) {
      // taller floor on phones: about 62% of the viewport height
      wrap.style.height = Math.round(Math.min(innerHeight * 0.62, 560)) + "px";
    } else if (!wide()) wrap.style.height = Math.round(wrap.clientWidth * V.h / V.w) + "px"; else wrap.style.height = "";
    fitScale = Math.min(wrap.clientWidth / V.w, wrap.clientHeight / V.h);
    if (phone() && !phoneInit) {           // start zoomed in so avatars read ~40px+; pinch out to see it all
      phoneInit = true;
      zoom = clamp(PHONE_AVATAR_PX / (ART_H * fitScale), 1, maxZoom());
    }
    if (!phone()) { zoom = 1; panX = panY = 0; }
    zoom = clamp(zoom, 1, maxZoom());
    applyTransform();
    clampBubbles();
  }
  // zoom around a wrap-relative point (px, py), keeping the stage point under it fixed
  function zoomAt(nz, px, py) {
    nz = clamp(nz, 1, maxZoom());
    const s0 = fitScale * zoom;
    const sxp = (px - tx) / s0, syp = (py - ty) / s0;     // stage coords under the point
    zoom = nz;
    const s1 = fitScale * zoom, V = view();
    panX = px - sxp * s1 - ((wrap.clientWidth - V.w * s1) / 2 - V.x * s1);
    panY = py - syp * s1 - ((wrap.clientHeight - V.h * s1) / 2 - V.y * s1);
    applyTransform();
    clampBubbles();
  }
  // Pinch-zoom on the stage only (phones). Touch uses touch events so one-finger vertical swipes
  // are left to the browser for normal page scroll; one-finger horizontal swipes pan the stage.
  // Trackpad pinch on desktop-class pointers arrives as ctrl+wheel and zooms around the cursor.
  (function gestures() {
    const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const mid = (a, b) => { const r = wrap.getBoundingClientRect(); return [(a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top]; };
    let pd = 0, pz = 1, panning = false, sx = 0, sy = 0, spx = 0, spy = 0, decided = false;
    wrap.addEventListener("touchstart", (e) => {
      if (!phone()) return;
      if (e.touches.length === 2) { pd = dist(e.touches[0], e.touches[1]); pz = zoom; panning = false; }
      else if (e.touches.length === 1) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; spx = panX; spy = panY; decided = false; panning = false; }
    }, { passive: true });
    wrap.addEventListener("touchmove", (e) => {
      if (!phone()) return;
      if (e.touches.length === 2 && pd > 0) {
        const [cx, cy] = mid(e.touches[0], e.touches[1]);
        zoomAt(pz * dist(e.touches[0], e.touches[1]) / pd, cx, cy);
        if (e.cancelable) e.preventDefault();
        return;
      }
      if (e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
      if (!decided) {
        if (Math.hypot(dx, dy) < 8) return;
        decided = true;
        const V = view();
        panning = Math.abs(dx) > Math.abs(dy) * 1.2 && V.w * fitScale * zoom > wrap.clientWidth + 2;
      }
      if (panning) { panX = spx + dx; applyTransform(); if (e.cancelable) e.preventDefault(); }
    }, { passive: false });
    const end = (e) => {
      if (e.touches.length < 2) pd = 0;
      if (e.touches.length === 0) {
        if (panning) suppressTap = true;
        panning = false;
        clampBubbles();
        setTimeout(() => { suppressTap = false; }, 80);
      }
    };
    wrap.addEventListener("touchend", end, { passive: true }); wrap.addEventListener("touchcancel", end, { passive: true });
    wrap.addEventListener("wheel", (e) => {
      if (!e.ctrlKey || !phone()) return;
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      zoomAt(zoom * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
  })();
  addEventListener("resize", fit);
  addEventListener("orientationchange", () => setTimeout(fit, 250));


  // ---- helpers ------------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmtAge = (s) => { s = Math.max(0, Math.round(s)); if (s < 60) return s + "s"; const m = Math.floor(s / 60); if (m < 60) return m + "m"; const h = Math.floor(m / 60); if (h < 48) return h + "h " + String(m % 60).padStart(2, "0") + "m"; return Math.floor(h / 24) + "d"; };
  const jst = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const tm = (ms) => jst.format(new Date(ms));
  const fnv = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

  // ---- state store ----------------------------------------------------------------
  const bots = new Map();      // slug -> {slug,name,room,state,task,waiting_on,since,updated,_u,_s} (updated/since in ms)
  let events = [];             // newest first, {t,slug,name,room,state,task,waiting_on,k}
  const evKeys = new Set();
  let lastId = null, cacheKey = null, first = true, rendered = false, dirty = false;
  ROSTER.forEach(([slug, name]) => bots.set(slug, { slug, name, room: "desk", state: null, task: "", waiting_on: null, agent_id: null, _u: 0, _s: 0 }));

  const ts = (v) => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
  // accept only v==1 objects with a usable slug; everything else (e.g. {"test":1}) is ignored
  function parseLine(msg) {
    let o; try { o = JSON.parse(msg); } catch (e) { return null; }
    if (!o || typeof o !== "object" || o.v !== 1 || typeof o.slug !== "string" || !SLUG_RE.test(o.slug)) return null;
    if (!ROOM_ORDER.includes(o.room) || !STATES.includes(o.state)) return null;
    const u = ts(o.updated); if (u === null) return null;
    const agent_id = typeof o.agent_id === "string" && AGENT_ID_RE.test(o.agent_id) ? o.agent_id
      : typeof o.bot_id === "string" && AGENT_ID_RE.test(o.bot_id) ? o.bot_id : null;
    return { slug: o.slug, name: (typeof o.name === "string" && o.name.trim() ? o.name : o.slug).slice(0, 40), room: o.room, state: o.state,
      task: typeof o.task === "string" ? o.task.slice(0, 120) : "", waiting_on: typeof o.waiting_on === "string" && o.waiting_on.trim() ? o.waiting_on.slice(0, 40) : null,
      agent_id, _u: u, _s: ts(o.since) ?? u };
  }
  function apply(rec) {
    const k = [rec.slug, rec._u, rec.state, rec.task].join("|");
    if (!evKeys.has(k)) {
      evKeys.add(k);
      events.push({ t: rec._u, slug: rec.slug, name: rec.name, room: rec.room, state: rec.state, task: rec.task, waiting_on: rec.waiting_on, k });
      events.sort((a, b) => b.t - a.t);
      if (events.length > MAX_EVENTS) events.length = MAX_EVENTS;
    }
    const cur = bots.get(rec.slug);
    if (!cur || rec._u >= cur._u) {
      if (cur && !rec.agent_id && cur.agent_id) rec.agent_id = cur.agent_id;
      else if (rec.agent_id) setAgentId(rec.slug, rec.agent_id);
      bots.set(rec.slug, rec);
    }
    dirty = true;
  }
  function handleNtfy(raw) {
    let e; try { e = JSON.parse(raw); } catch (x) { return; }
    if (!e || e.event !== "message" || typeof e.message !== "string") return;
    if (e.id) lastId = e.id;
    const rec = parseLine(e.message); if (rec) apply(rec);
  }

  // ---- cache (key = SHA-256 of the topic, never the topic itself) ---------------------
  async function makeKey() {
    let h;
    try { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("floor:" + topic)); h = Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32); }
    catch (e) { h = "f" + fnv("floor:" + topic).toString(16); }
    cacheKey = "floor:v1:" + h;
    agentMapKey = "floor:agents:v1:" + h;
    loadAgentMap();
  }
  function loadCache() {
    try {
      const c = JSON.parse(localStorage.getItem(cacheKey) || "null"); if (!c) return false;
      (c.bots || []).forEach((r) => { if (r && SLUG_RE.test(r.slug) && ROOM_ORDER.includes(r.room) && STATES.includes(r.state) && Number.isFinite(r._u)) { r._s = Number.isFinite(r._s) ? r._s : r._u; bots.set(r.slug, r); } });
      (c.events || []).forEach((e) => { if (e && e.k && !evKeys.has(e.k)) { evKeys.add(e.k); events.push(e); } });
      events.sort((a, b) => b.t - a.t); events.length = Math.min(events.length, MAX_EVENTS);
      return true;
    } catch (e) { return false; }
  }
  function saveCache() {
    try {
      const out = []; bots.forEach((b) => { if (b.state) out.push(b); });
      localStorage.setItem(cacheKey, JSON.stringify({ bots: out, events }));
    } catch (e) {}
  }

  // ---- freshness ------------------------------------------------------------------
  function view_(b, now) {
    const o = { slug: b.slug, name: b.name, room: b.room, state: b.state, waiting_on: b.waiting_on, task: b.task, glow: false, effective: "unknown", age_s: 0, since_age_s: 0 };
    if (!b.state) { o.effective = "unknown"; o.task = ""; o.nosignal = true; return o; }
    o.age_s = Math.max(0, (now - b._u) / 1000); o.since_age_s = Math.max(0, (now - b._s) / 1000);
    o.glow = b.state === "waiting" && b.waiting_on === "christopher";
    if (b.state === "working") {
      if (o.age_s < STALE_S) o.effective = "working";
      else if (o.age_s < UNKNOWN_S) o.effective = "stale";
      else { o.effective = "unknown"; o.task = ""; }
    } else o.effective = b.state;     // waiting never expires; error is sticky; resting is idle
    return o;
  }

  // ---- avatars ---------------------------------------------------------------------
  let SPOTS = null;
  const avatars = new Map();
  const layer = $("avatars");
  function slotXY(room, idx) { const s = SPOTS[room], n = s.length, base = s[idx % n], lap = Math.floor(idx / n); return [base[0] + lap * 16, base[1] + lap * 8]; }
  function assignSlots(list) {
    const taken = Object.fromEntries(ROOM_ORDER.map((r) => [r, new Set()])), want = [];
    list.slice().sort((x, y) => x.slug.localeCompare(y.slug)).forEach((b) => {
      const a = avatars.get(b.slug);
      if (a && a.room === b.room && a.slot >= 0 && !taken[b.room].has(a.slot)) taken[b.room].add(a.slot); else want.push(b);
    });
    const out = {};
    want.forEach((b) => {
      const n = SPOTS[b.room].length; let i = fnv(b.slug) % n, k = 0;
      while (taken[b.room].has(i) && k < n) { i = (i + 1) % n; k++; }
      if (taken[b.room].has(i)) { i = n; while (taken[b.room].has(i)) i++; }
      taken[b.room].add(i); out[b.slug] = i;
    });
    return out;
  }
  function go(a, x, y, animate) {
    const el = a.el;
    const dx = x - (parseFloat(el.style.left) || 0), dy = y - (parseFloat(el.style.top) || 0), dist = Math.hypot(dx, dy);
    let d = 0;
    if (animate && dist > 2) { d = Math.min(3.4, Math.max(0.8, dist / 170)); el.style.transitionDuration = `${d}s`; el.classList.add("walking"); }
    else el.style.transitionDuration = "0s";
    el.style.left = x + "px"; el.style.top = y + "px"; el.style.zIndex = Math.round(y);
    return d;
  }
  function walk(a, pts, animate) {
    clearTimeout(a.t); a.queue = pts.slice();
    const step = () => { const p = a.queue.shift(); if (!p) { a.el.classList.remove("walking"); clampBubbles(); return; } const d = go(a, p[0], p[1], animate); a.t = setTimeout(step, d * 1000 + 40); };
    step();
  }
  function bubbleHTML(b) {
    let meta = "";
    if (b.nosignal) return "";   // never heard from: name tag only, no bubble
    else if (b.state === "waiting") meta = `waiting${b.waiting_on ? " on " + esc(b.waiting_on) : ""} · ${fmtAge(b.since_age_s)}`;
    else if (b.effective === "stale") meta = `stale · ${fmtAge(b.age_s)} ago`;
    else if (b.effective === "unknown") meta = `no signal · ${fmtAge(b.age_s)}`;
    else if (b.state === "error") meta = `error · ${fmtAge(b.age_s)}`;
    else if (b.state === "resting") meta = "resting";
    const text = b.task || (b.effective === "unknown" ? "" : "…");
    return `${text ? `<span class="t">${esc(text)}</span>` : ""}${meta ? `<span class="m">${meta}</span>` : ""}`;
  }
  const LIGHT = (b) => b.effective === "stale" || b.effective === "unknown" ? "working" : b.state === "waiting" ? (b.glow ? "waiting" : "working") : b.state;
  function setAvatarImg(img, slug, stale) {
    const base = KNOWN_AVATARS.has(slug) ? slug : "template";
    const want = `assets/avatar-${base}${stale ? "-stale" : ""}.svg?v=6`;
    if (img.dataset.want !== want) { img.dataset.want = want; img.src = want; }
  }
  function updateAvatar(a, b) {
    const el = a.el, eff = b.effective, stale = eff === "stale" || eff === "unknown";
    const walking = el.classList.contains("walking");
    el.className = `av asset s-${stale ? eff : b.state} ` + (b.glow ? "glow " : "") + (walking ? "walking" : "");
    el.title = `${b.name} · ${eff} · ${ROOM_LABEL[b.room]}${b.task ? "\n" + b.task : ""}`;
    const bub = el.querySelector(".bubble");
    bub.innerHTML = bubbleHTML(b);
    bub.className = "bubble speech-bubble speech-bubble--clamp speech-bubble--" + (stale ? "resting" : b.state === "waiting" ? (b.glow ? "waiting" : "working") : b.state);
    bub.style.display = bub.innerHTML ? "" : "none";
    el.querySelector(".nm").textContent = b.name;
    const img = el.querySelector("img.avatar");
    setAvatarImg(img, b.slug, stale);
    img.classList.toggle("avatar--bob", eff === "working" || (b.state === "waiting" && !stale));
    el.querySelector(".status-light").className = "status-light status-light--" + LIGHT(b) + (stale ? " status-light--stale" : "");
  }
  function makeAvatar(slug) {
    const el = document.createElement("div");
    el.className = "av asset"; el.dataset.slug = slug;
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute("aria-pressed", "false");
    el.innerHTML = `<div class="bubble"></div><div class="gl"></div><img class="avatar" alt="" draggable="false"><span class="status-light"></span><div class="nm"></div>`;
    const activate = (e) => { e.stopPropagation(); if (suppressTap) return; selectBot(slug); };
    el.addEventListener("click", activate);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(e); } });
    layer.appendChild(el);
    return { el, room: null, slot: -1 };
  }
  // keep each bubble inside the visible stage window (shift sideways, tail keeps pointing at the avatar)
  function clampBubbles() {
    if (!SPOTS) return;
    const V = view(), m = 10 / scale;
    avatars.forEach((a) => {
      const bub = a.el.querySelector(".bubble"); if (!bub || bub.style.display === "none") return;
      bub.style.setProperty("--bx", "0px"); bub.style.setProperty("--by", "0px");
      const x = parseFloat(a.el.style.left) || 0, w = bub.offsetWidth * inv;
      const L = x - 26 * inv, R = L + w;
      let dx = 0;
      if (R > V.x + V.w - m) dx = V.x + V.w - m - R;
      if (L + dx < V.x + m) dx = V.x + m - L;
      bub.style.marginLeft = dx.toFixed(1) + "px";
      const tl = Math.max(14, Math.min(bub.offsetWidth - 30, 20 - dx / inv));
      bub.style.setProperty("--tl", tl.toFixed(1) + "px");
    });
    avatars.forEach((a) => { const nm = a.el.querySelector(".nm"); if (nm) { nm.style.setProperty("--nx", "0px"); nm.style.setProperty("--ny", "0px"); } });
    separateLabels();
  }
  // phones: when 3+ bots crowd a room, bubbles / name tags can overlap. Nudge colliding labels apart
  // (sideways first, then stack upward) until nothing overlaps. Offsets are in stage units.
  function separateLabels() {
    if (!phone() || !scale) return;
    const labs = [];
    avatars.forEach((a) => {
      if (a.el.classList.contains("gone")) return;
      const bub = a.el.querySelector(".bubble"), nm = a.el.querySelector(".nm");
      if (bub && bub.style.display !== "none" && bub.offsetWidth) labs.push({ el: bub, kind: "b", ax: 0, ay: 0 });
      if (nm && nm.offsetWidth) labs.push({ el: nm, kind: "n", ax: 0, ay: 0 });
    });
    if (labs.length < 3) return;
    const wr = wrap.getBoundingClientRect();
    const rect = (l) => { const r = l.el.getBoundingClientRect(); return { l: r.left - wr.left, t: r.top - wr.top, r: r.right - wr.left, b: r.bottom - wr.top }; };
    const GAP = 4;
    const hit = (p, q) => p.l < q.r + GAP && q.l < p.r + GAP && p.t < q.b + GAP && q.t < p.b + GAP;
    const apply = (l) => {
      if (l.kind === "b") { l.el.style.setProperty("--bx", l.ax.toFixed(1) + "px"); l.el.style.setProperty("--by", l.ay.toFixed(1) + "px"); }
      else { l.el.style.setProperty("--nx", l.ax.toFixed(1) + "px"); l.el.style.setProperty("--ny", l.ay.toFixed(1) + "px"); }
    };
    const m = 6;
    for (let iter = 0; iter < 40; iter++) {
      let moved = false;
      const rs = labs.map(rect);
      for (let i = 0; i < labs.length; i++) for (let j = i + 1; j < labs.length; j++) {
        if (!hit(rs[i], rs[j])) continue;
        // move the lower label (larger top) ... choose the one lower on screen to move? We move the upper one up to stack.
        let up = i, lo = j;
        if (rs[j].t < rs[i].t) { up = j; lo = i; }
        const A = rs[up], B = rs[lo];
        const ovX = Math.min(A.r, B.r) - Math.max(A.l, B.l) + GAP;
        const ovY = Math.min(A.b, B.b) - Math.max(A.t, B.t) + GAP;
        const U = labs[up];
        // try sideways if the horizontal overlap is the smaller one and there is room
        let done = false;
        if (ovX < ovY * 1.2) {
          const dir = (A.l + A.r) / 2 < (B.l + B.r) / 2 ? -1 : 1;
          const nx = A.l + dir * ovX, nr = A.r + dir * ovX;
          if (nx >= m && nr <= wrap.clientWidth - m) { U.ax += dir * ovX / scale; apply(U); done = true; }
        }
        if (!done) {   // stack upward
          U.ay -= ovY / scale; apply(U);
        }
        moved = true;
        rs[up] = rect(U);
      }
      if (!moved) break;
    }
  }

  function syncAvatars(list) {
    const assigned = assignSlots(list), live = new Set();
    list.forEach((b) => {
      live.add(b.slug);
      let a = avatars.get(b.slug), isNew = false;
      if (!a) { a = makeAvatar(b.slug); avatars.set(b.slug, a); isNew = true; }
      const slot = a.room === b.room && a.slot >= 0 && !(b.slug in assigned) ? a.slot : assigned[b.slug];
      const [x, y] = slotXY(b.room, slot);
      if (isNew) {
        if (first) go(a, x, y, false);
        else { go(a, DOOR[0], DOOR[1], false); a.el.style.opacity = 0; void a.el.offsetWidth; a.el.style.opacity = ""; walk(a, [[x, y]], true); }
      } else if (a.room !== b.room || a.slot !== slot) {
        walk(a, [...(a.room !== b.room ? [AISLE] : []), [x, y]], true);
      }
      a.room = b.room; a.slot = slot;
      updateAvatar(a, b);
    });
    first = false;
    clampBubbles();
  }

  // ---- sidebar / header chips / log ------------------------------------------------------
  function renderSide(list) {
    $("rooms").innerHTML = ROOM_ORDER.map((r) => {
      const names = list.filter((b) => b.room === r).map((b) => b.name);
      return `<li data-room="${r}"><span class="dot"></span><span class="nm">${esc(ROOM_LABEL[r])}<span class="who">${names.length ? esc(names.join(", ")) : "empty"}</span></span><span class="ct">${names.length}</span></li>`;
    }).join("");
    $("chips").innerHTML = ROOM_ORDER.map((r) => `<span class="chip" data-room="${r}"><i class="dot"></i>${esc(ROOM_LABEL[r].split(" ")[0])} <b>${list.filter((b) => b.room === r).length}</b></span>`).join("");
    const cnt = {}; list.forEach((b) => { cnt[b.effective] = (cnt[b.effective] || 0) + 1; });
    const glowN = list.filter((b) => b.glow).length;
    $("summary").innerHTML = ["working", "waiting", "error", "resting", "stale", "unknown"].filter((k) => cnt[k] || ["working", "waiting", "resting"].includes(k))
      .map((k) => `<span class="pill ${k}${cnt[k] ? "" : " zero"}"><b>${cnt[k] || 0}</b> ${k}${k === "waiting" && glowN ? ` (${glowN} on Christopher)` : ""}</span>`).join("");
    $("botlist").innerHTML = list.map((b) => {
      let sub = b.nosignal ? "no signal yet" : b.effective + " · " + ROOM_LABEL[b.room].toLowerCase();
      if (b.state === "waiting") sub = `waiting${b.waiting_on ? " on " + b.waiting_on : ""} · ${fmtAge(b.since_age_s)}`;
      else if (b.effective === "stale" || b.effective === "unknown") sub += b.nosignal ? "" : ` · ${fmtAge(b.age_s)}`;
      const linked = agentId(b.slug) ? " linked" : "";
      return `<li data-slug="${esc(b.slug)}" class="${b.glow ? "glow " : ""}${b.state === "error" ? "error" : ""}${linked}"><span class="bn">${esc(b.name)}</span><span class="us" title="no real usage source yet">usage n/a</span><span class="bs">${esc(sub)}</span></li>`;
    }).join("");
    $("botlist").querySelectorAll("li[data-slug]").forEach((li) => {
      li.setAttribute("role", "button");
      li.setAttribute("tabindex", "0");
      const slug = li.dataset.slug;
      const activate = (e) => { e.stopPropagation(); selectBot(slug); document.body.classList.remove("drawer"); $("menu").setAttribute("aria-expanded", false); };
      li.onclick = activate;
      li.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(e); } };
    });
    document.body.classList.toggle("has-glow", glowN > 0);
  }
  function renderEvents() {
    $("events").innerHTML = events.length ? events.map((e) =>
      `<li><span class="tm">${tm(e.t)}</span><span class="who">${esc(e.name)}</span><span class="st ${e.state}">${e.state}${e.state === "waiting" && e.waiting_on ? " → " + esc(e.waiting_on) : ""}<span class="rm"> · ${esc(ROOM_LABEL[e.room] || e.room)}</span></span><span class="tk">${esc(e.task)}</span></li>`
    ).join("") : `<li class="empty">no events yet</li>`;
  }
  function render() {
    if (!SPOTS) return;
    const now = Date.now();
    const list = Array.from(bots.values()).map((b) => view_(b, now)).sort((a, b) => a.slug.localeCompare(b.slug));
    syncAvatars(list); renderSide(list); renderEvents();
    if (selectedSlug) renderBotCard();
    rendered = true; document.body.dataset.ready = "1";
    if (dirty) { saveCache(); dirty = false; }
  }
  let rq = 0; const scheduleRender = () => { if (!rq) rq = setTimeout(() => { rq = 0; render(); }, 60); };

  // ---- network ------------------------------------------------------------------------------
  let es = null, retry = 0, reTimer = 0, conn = "connecting";
  function setConn(s) {
    conn = s;
    const txt = s === "live" ? "live" : s === "offline" ? "reconnecting…" : "connecting…";
    $("live").textContent = txt; $("live").className = "sub " + s;
    $("sync").className = "muted" + (s === "offline" ? " bad" : ""); $("sync").textContent = txt + (lastEventAt ? ` · last update ${tm(lastEventAt)} JST` : "");
  }
  let lastEventAt = 0;
  async function loadHistory(since) {
    const r = await fetch(`${NTFY}${encodeURIComponent(topic)}/json?poll=1&since=${since}`, { cache: "no-store", referrerPolicy: "no-referrer" });
    if (!r.ok) throw new Error("history " + r.status);
    const text = await r.text();
    text.split("\n").forEach((l) => { if (l.trim()) handleNtfy(l); });
    lastEventAt = Date.now();
  }
  function openStream() {
    clearTimeout(reTimer); if (es) { es.onerror = es.onmessage = es.onopen = null; es.close(); }
    const since = lastId || "12h";
    es = new EventSource(`${NTFY}${encodeURIComponent(topic)}/sse?since=${since}`);
    es.onopen = () => { retry = 0; setConn("live"); };
    es.onmessage = (m) => { lastEventAt = Date.now(); handleNtfy(m.data); setConn("live"); scheduleRender(); };
    es.onerror = () => {
      setConn("offline");
      if (es.readyState === 2) {     // closed by the browser: reconnect ourselves, with backoff
        const wait = Math.min(30000, 1000 * Math.pow(2, retry++));
        reTimer = setTimeout(async () => { try { await loadHistory(lastId || "12h"); scheduleRender(); } catch (e) {} openStream(); }, wait);
      }
    };
  }
  document.addEventListener("visibilitychange", () => {      // iOS suspends background pages: catch up on return
    if (document.visibilityState !== "visible") return;
    loadHistory(lastId || "12h").then(scheduleRender).catch(() => {});
    if (!es || es.readyState === 2) openStream();
    render(); fit();
  });

  // ---- boot --------------------------------------------------------------------------------------
  applyTheme();
  (async function boot() {
    await makeKey();
    const cached = loadCache();
    try {
      try {
        const links = await (await fetch("assets/bot-chats.json?v=6")).json();
        if (links && typeof links === "object") ROSTER.forEach(([slug]) => { const id = parseAgentId(links[slug] || ""); if (id && !agentMap[slug]) agentMap[slug] = id; });
      } catch (e) {}
      const sp = await (await fetch("assets/spots.json?v=6")).json();
      if (!ROOM_ORDER.every((r) => Array.isArray(sp[r]) && sp[r].length)) throw new Error("spots");
      SPOTS = sp;
    } catch (e) { $("live").textContent = "could not load the office art"; return; }
    ["day", "night"].forEach((m) => { const i = document.createElement("img"); i.id = "floor-" + m; i.className = "floorimg"; i.alt = ""; i.src = `assets/floor-${m}.svg?v=6`; stage.insertBefore(i, layer); });
    stage.classList.add("assets"); stage.style.width = STAGE.w + "px"; stage.style.height = STAGE.h + "px";
    stage.classList.toggle("floor--night", night);
    fit();
    if (cached) render();
    setConn("connecting");
    try { await loadHistory("12h"); lastEventAt = Date.now(); } catch (e) { setConn("offline"); }
    render();                     // after history: first paint without animation (if there was no cache)
    openStream();
    setInterval(() => { render(); }, TICK_MS);   // ages and freshness advance on their own
    new ResizeObserver(fit).observe(wrap);
  })();
  window.__floor = { avatars };
})();
