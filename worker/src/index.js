// RS3 market watcher
// Polls the RuneScape Wiki real-time prices every couple of minutes and serves
// three things the browser can't compute on its own:
//   /dumps   - items being actively sold off (price below baseline + instasell spike)
//   /pumps   - items being actively bought up (price above baseline + instabuy spike)
//   /changes - a real, server-tracked 24h price change for the whole catalog
// Data lives in KV so it survives restarts and is shared by every visitor.

const WIKI = "https://prices.runescape.wiki/api/v2/rs";
const UA = { "User-Agent": "rs3-flipping-tool market-watcher (github.com/fazzirs)", "Accept": "application/json" };

const WINDOW    = 15;             // short price snapshots kept per item (~30 min)
const MIN_VOL   = 8000;           // only watch items trading at least this much/day
const MOVE      = 4;              // price must move >=4% vs its recent baseline
const SPIKE     = 1.8;            // volume on the active side must run >=1.8x normal
const SHORTLIST = 25;             // confirm this many biggest movers via timeseries
const SNAP_EVERY = 58 * 60 * 1000; // take a whole-catalog snapshot about hourly
const SNAP_KEEP  = 26;            // keep ~25h of hourly snapshots for the 24h change

async function jget(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(url + " -> " + r.status);
  return r.json();
}
const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const STRONG = 6;                 // only ping for moves at least this big
const COOLDOWN = 6 * 3600 * 1000; // don't re-ping the same item within 6h

// slim {id:name} map, cached ~24h in KV (only fetched when we actually need to notify)
async function names(env) {
  try { const m = JSON.parse(await env.DUMPS.get("names")); if (m && Date.now() - m.t < 24 * 3600 * 1000) return m.n; } catch (e) {}
  try {
    const mp = await jget(WIKI + "/mapping");
    const n = {}; (Array.isArray(mp) ? mp : []).forEach(x => { if (x.id != null) n[x.id] = x.name; });
    await env.DUMPS.put("names", JSON.stringify({ t: Date.now(), n }));
    return n;
  } catch (e) { return {}; }
}
const prune = (n, now) => { const o = {}; for (const k in n) if (now - n[k] < 24 * 3600 * 1000) o[k] = n[k]; return o; };

// recent official RuneScape news/updates (cached ~1h), used to flag items an update may move
async function news(env) {
  try { const m = JSON.parse(await env.DUMPS.get("news")); if (m && Date.now() - m.t < 3600 * 1000) return m.items; } catch (e) {}
  try {
    const r = await fetch("https://secure.runescape.com/m=news/latest_news.rss", { headers: { "User-Agent": UA["User-Agent"] } });
    const xml = await r.text();
    const clean = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, "")
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, "&").replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").trim();
    const g = (s, tag) => { const x = s.match(new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">")); return x ? clean(x[1]) : ""; };
    const items = []; const re = /<item>([\s\S]*?)<\/item>/g; let m;
    while ((m = re.exec(xml))) { const b = m[1]; items.push({ title: g(b, "title"), desc: g(b, "description"), cat: g(b, "category"), date: g(b, "pubDate"), link: g(b, "link") }); }
    const out = items.slice(0, 15);
    await env.DUMPS.put("news", JSON.stringify({ t: Date.now(), items: out }));
    return out;
  } catch (e) { return []; }
}

// Discord ping when a strong new dump/pump fires (needs the DISCORD_WEBHOOK secret)
async function notify(env, dumps, pumps, state) {
  const hook = env.DISCORD_WEBHOOK; if (!hook) return;
  const notified = state.notified || {}, now = Date.now(), picks = [];
  for (const d of dumps) if (d.dropPct <= -STRONG && (!notified["d" + d.id] || now - notified["d" + d.id] > COOLDOWN)) picks.push(["dump", d]);
  for (const p of pumps) if (p.dropPct >= STRONG && (!notified["p" + p.id] || now - notified["p" + p.id] > COOLDOWN)) picks.push(["pump", p]);
  if (!picks.length) { state.notified = prune(notified, now); return; }
  const nm = await names(env);
  for (const [kind, m] of picks.slice(0, 6)) {
    const name = nm[m.id] || ("Item " + m.id);
    const arrow = kind === "dump" ? "▼" : "▲", word = kind === "dump" ? "sold off" : "bought up", side = kind === "dump" ? "sells" : "buys";
    const price = (m.cur != null ? m.cur.toLocaleString() : "?") + " gp";
    const content = `${arrow} **${name}** is being ${word} — ${m.dropPct > 0 ? "+" : ""}${m.dropPct.toFixed(1)}% on ${m.spike}× ${side} · now ${price}`;
    try { await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content }) }); } catch (e) {}
    notified[(kind === "dump" ? "d" : "p") + m.id] = now;
  }
  state.notified = prune(notified, now);
}

// how much heavier is the active side of the book now vs normal, from 24h timeseries
async function spikeOf(id, field) {
  const ts = await jget(WIKI + "/timeseries?id=" + id + "&lookback=24h");
  const pts = (ts.data || []).filter(x => x[field] != null);
  if (pts.length < 8) return 0;
  const nRec = Math.max(2, Math.round(pts.length * 0.12));
  const rec = pts.slice(-nRec), bas = pts.slice(0, pts.length - nRec);
  const baseV = median(bas.map(x => x[field])) || 1;
  const recV = median(rec.map(x => x[field]));
  return recV / baseV;
}

async function poll(env) {
  const [latest, volumes] = await Promise.all([jget(WIKI + "/latest"), jget(WIKI + "/volumes")]);
  const L = latest.data || {}, V = volumes.data || {};

  let state = {};
  try { state = JSON.parse(await env.DUMPS.get("state")) || {}; } catch (e) {}
  const now = Date.now();
  const doSnap = !state.lastSnapT || now - state.lastSnapT > SNAP_EVERY;  // hourly whole-catalog snapshot
  let snaps = null;                                                        // only touched on snapshot polls
  if (doSnap) { try { snaps = JSON.parse(await env.DUMPS.get("snaps")) || []; } catch (e) { snaps = []; } }
  const hist = state.hist || {};
  const vprev = state.vprev || {};   // last daily-volume reading per item
  const vhist = state.vhist || {};   // rolling per-poll trade counts (volume deltas)

  // roll the short price + trade-rate windows forward for every liquid item
  for (const id in L) {
    const p = L[id]; if (p.low == null) continue;
    if ((V[id] || 0) < MIN_VOL) continue;
    const arr = hist[id] || [];
    arr.push(p.low);
    while (arr.length > WINDOW) arr.shift();
    hist[id] = arr;
    const cv = V[id] || 0, pv = vprev[id];
    if (pv != null) {                // trades since last poll; ignore the daily reset (negative)
      const dv = cv - pv;
      if (dv >= 0) { const dh = vhist[id] || []; dh.push(dv); while (dh.length > WINDOW) dh.shift(); vhist[id] = dh; }
    }
    vprev[id] = cv;
  }
  for (const id in hist) { if ((V[id] || 0) < MIN_VOL) { delete hist[id]; delete vhist[id]; delete vprev[id]; } }

  // stage 1: cheap mover scan from our own rolling history
  const fallers = [], risers = [];
  for (const id in hist) {
    const arr = hist[id];
    if (arr.length < 6) continue;
    const nRec = Math.max(2, Math.round(arr.length * 0.25));
    const recent = arr.slice(-nRec), base = arr.slice(0, arr.length - nRec);
    const basePrice = median(base), recPrice = median(recent);
    if (!basePrice) continue;
    const pct = (recPrice - basePrice) / basePrice * 100;
    const row = { id: +id, movePct: +pct.toFixed(2), basePrice: Math.round(basePrice), recPrice: Math.round(recPrice), cur: L[id].low, vol: V[id] || 0 };
    if (pct <= -MOVE) fallers.push(row);
    else if (pct >= MOVE) risers.push(row);
  }
  fallers.sort((a, b) => a.movePct - b.movePct);
  risers.sort((a, b) => b.movePct - a.movePct);

  // stage 2: confirm the volume spike on the active side of the book
  async function confirm(list, field) {
    const out = [];
    await Promise.all(list.slice(0, SHORTLIST).map(async d => {
      try {
        const spike = await spikeOf(d.id, field);
        if (spike >= SPIKE) out.push({ ...d, dropPct: d.movePct, spike: +spike.toFixed(2), score: Math.abs(d.movePct) * Math.min(spike, 6) });
      } catch (e) {}
    }));
    out.sort((a, b) => b.score - a.score);
    return out;
  }
  const [dumps, pumps] = await Promise.all([confirm(fallers, "lowPriceVolume"), confirm(risers, "highPriceVolume")]);
  await notify(env, dumps, pumps, state);   // ping Discord on strong new movers (if a webhook is set)

  // whole-catalog 24h change + market index: recomputed only on the hourly snapshot poll
  // (keeps KV reads/writes low — this is the heavy data). Between snapshots we reuse
  // what's already stored in state.
  let snapsDirty = false;
  if (doSnap) {
    const p = {}; for (const id in L) { if (L[id].low != null) p[id] = L[id].low; }
    snaps.push({ t: now, p }); while (snaps.length > SNAP_KEEP) snaps.shift();
    snapsDirty = true; state.lastSnapT = now;
    const target = now - 24 * 3600 * 1000;
    let ref = null, best = Infinity;
    for (const s of snaps) { const diff = Math.abs(s.t - target); if (diff < best) { best = diff; ref = s; } }
    const changes = {};
    if (ref) { for (const id in L) { const c = L[id].low, o = ref.p[id]; if (c != null && o) changes[id] = +(((c - o) / o) * 100).toFixed(2); } state.changeAgeH = +((now - ref.t) / 3600000).toFixed(1); }
    state.changes = changes;
    const base = snaps[0].p;
    state.index = snaps.map(s => { let sum = 0, n = 0; for (const id in base) { const b = base[id], c = s.p[id]; if (b && c) { sum += c / b; n++; } } return { t: s.t, v: n ? +((sum / n) * 100).toFixed(2) : 100 }; });
  }

  // #4: unusual-volume radar — items trading far faster than their own normal rate
  const heating = [];
  for (const id in vhist) {
    const dh = vhist[id]; if (dh.length < 6) continue;
    const cur = dh[dh.length - 1], med = median(dh.slice(0, -1));
    if (med > 0 && cur >= med * 3 && cur >= 30) heating.push({ id: +id, rate: +(cur / med).toFixed(2), cur: L[id] ? L[id].low : null, vol: V[id] || 0, score: cur / med });
  }
  heating.sort((a, b) => b.score - a.score);

  state.hist = hist; state.vprev = vprev; state.vhist = vhist;
  state.dumps = dumps; state.pumps = pumps;
  state.heating = heating.slice(0, 30); state.updated = now;
  await env.DUMPS.put("state", JSON.stringify(state));            // one write per poll
  if (snapsDirty) await env.DUMPS.put("snaps", JSON.stringify(snaps)); // only hourly
  return { dumps: dumps.length, pumps: pumps.length, changes: Object.keys(state.changes || {}).length, heating: heating.length, index: (state.index || []).length };
}

const CORS = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json", "Cache-Control": "public, max-age=30" };
async function readState(env) { try { return JSON.parse(await env.DUMPS.get("state")) || {}; } catch (e) { return {}; } }

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(poll(env)); },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/dumps") { const s = await readState(env); return new Response(JSON.stringify({ updated: s.updated || 0, dumps: s.dumps || [] }), { headers: CORS }); }
    if (url.pathname === "/pumps") { const s = await readState(env); return new Response(JSON.stringify({ updated: s.updated || 0, pumps: s.pumps || [] }), { headers: CORS }); }
    if (url.pathname === "/changes") { const s = await readState(env); return new Response(JSON.stringify({ updated: s.updated || 0, ageH: s.changeAgeH || 0, changes: s.changes || {} }), { headers: CORS }); }
    if (url.pathname === "/heating") { const s = await readState(env); return new Response(JSON.stringify({ updated: s.updated || 0, heating: s.heating || [] }), { headers: CORS }); }
    if (url.pathname === "/index") { const s = await readState(env); return new Response(JSON.stringify({ updated: s.updated || 0, index: s.index || [] }), { headers: CORS }); }
    if (url.pathname === "/news") { const items = await news(env); return new Response(JSON.stringify({ items }), { headers: CORS }); }
    if (url.pathname === "/scan") { const d = await poll(env); return new Response(JSON.stringify({ ran: true, ...d }), { headers: CORS }); }
    return new Response("rs3 market watcher — GET /dumps /pumps /changes /heating /index /news", { headers: { ...CORS, "Content-Type": "text/plain" } });
  }
};
