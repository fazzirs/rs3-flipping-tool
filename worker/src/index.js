// RS3 dump watcher
// Polls the RuneScape Wiki real-time prices every couple of minutes, keeps a
// rolling price window for the liquid items, confirms genuine sell-offs with a
// short timeseries check (price below its recent baseline AND a spike in
// instasells), and serves the result at /dumps for the flipping site to read.

const WIKI = "https://prices.runescape.wiki/api/v2/rs";
const UA = { "User-Agent": "rs3-flipping-tool dump-watcher (github.com/fazzirs)", "Accept": "application/json" };

const WINDOW    = 15;    // snapshots kept per item (~30 min at a 2-min poll)
const MIN_VOL   = 8000;  // only watch items trading at least this much per day
const DROP      = -4;    // price must sit >=4% below its recent baseline
const SPIKE     = 1.8;   // instasells must run >=1.8x their normal rate
const SHORTLIST = 25;    // confirm this many biggest droppers via timeseries

async function jget(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(url + " -> " + r.status);
  return r.json();
}
const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

async function poll(env) {
  const [latest, volumes] = await Promise.all([jget(WIKI + "/latest"), jget(WIKI + "/volumes")]);
  const L = latest.data || {}, V = volumes.data || {};

  let state = {};
  try { state = JSON.parse(await env.DUMPS.get("state")) || {}; } catch (e) {}
  const hist = state.hist || {};   // id -> [recent instasell prices]

  // roll the price window forward for every liquid item
  for (const id in L) {
    const p = L[id]; if (p.low == null) continue;
    if ((V[id] || 0) < MIN_VOL) continue;
    const arr = hist[id] || [];
    arr.push(p.low);
    while (arr.length > WINDOW) arr.shift();
    hist[id] = arr;
  }
  for (const id in hist) { if ((V[id] || 0) < MIN_VOL) delete hist[id]; }

  // stage 1: cheap price-drop scan from our own rolling history
  const drops = [];
  for (const id in hist) {
    const arr = hist[id];
    if (arr.length < 6) continue;                       // let some history build first
    const nRec = Math.max(2, Math.round(arr.length * 0.25));
    const recent = arr.slice(-nRec), base = arr.slice(0, arr.length - nRec);
    const basePrice = median(base), recPrice = median(recent);
    if (!basePrice) continue;
    const dropPct = (recPrice - basePrice) / basePrice * 100;
    if (dropPct <= DROP) drops.push({ id: +id, dropPct, basePrice: Math.round(basePrice), recPrice: Math.round(recPrice), cur: L[id].low, vol: V[id] || 0 });
  }
  drops.sort((a, b) => a.dropPct - b.dropPct);
  const short = drops.slice(0, SHORTLIST);

  // stage 2: confirm the instasell spike from each candidate's 24h timeseries
  const confirmed = [];
  await Promise.all(short.map(async d => {
    try {
      const ts = await jget(WIKI + "/timeseries?id=" + d.id + "&lookback=24h");
      const pts = (ts.data || []).filter(x => x.lowPriceVolume != null);
      if (pts.length < 8) return;
      const nRec = Math.max(2, Math.round(pts.length * 0.12));
      const rec = pts.slice(-nRec), bas = pts.slice(0, pts.length - nRec);
      const baseSell = median(bas.map(x => x.lowPriceVolume)) || 1;
      const recSell = median(rec.map(x => x.lowPriceVolume));
      const spike = recSell / baseSell;
      if (spike >= SPIKE) confirmed.push({ ...d, spike: +spike.toFixed(2), score: Math.abs(d.dropPct) * Math.min(spike, 6) });
    } catch (e) {}
  }));
  confirmed.sort((a, b) => b.score - a.score);

  state.hist = hist;
  state.dumps = confirmed;
  state.updated = Date.now();
  await env.DUMPS.put("state", JSON.stringify(state));
  return confirmed;
}

const CORS = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json", "Cache-Control": "public, max-age=30" };

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(poll(env)); },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/dumps") {
      let state = {};
      try { state = JSON.parse(await env.DUMPS.get("state")) || {}; } catch (e) {}
      return new Response(JSON.stringify({ updated: state.updated || 0, dumps: state.dumps || [] }), { headers: CORS });
    }
    if (url.pathname === "/scan") {                      // manual trigger, handy for the first run / testing
      const d = await poll(env);
      return new Response(JSON.stringify({ ran: true, count: d.length, dumps: d }), { headers: CORS });
    }
    return new Response("rs3 dump watcher — GET /dumps", { headers: { ...CORS, "Content-Type": "text/plain" } });
  }
};
