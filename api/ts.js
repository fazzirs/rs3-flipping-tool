// Cached proxy for RuneScape Wiki price history (timeseries).
// One shared fetch per (id,lookback) is cached at Vercel's edge, so repeat
// chart/sparkline views are instant and we stop hammering the wiki per browser.
export default async function handler(req, res) {
  const id = req.query.id;
  const lookback = req.query.lookback;
  const ok = /^\d+$/.test(String(id || "")) && ["6h", "24h", "7d", "30d", "6m", "1y"].includes(String(lookback || ""));
  if (!ok) {
    res.status(400).json({ error: "id (number) and lookback (6h|24h|7d|30d|6m|1y) required" });
    return;
  }
  try {
    const r = await fetch(
      "https://prices.runescape.wiki/api/v2/rs/timeseries?id=" + encodeURIComponent(id) + "&lookback=" + encodeURIComponent(lookback),
      { headers: { "User-Agent": "rs3-flipping-tool (personal project - github.com/fazzirs)", "Accept": "application/json" } }
    );
    if (!r.ok) {
      res.status(502).json({ error: "upstream " + r.status });
      return;
    }
    const data = await r.json();
    // edge-cache: fresh for 5 min, serve stale up to 30 min while revalidating
    res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=1800");
    res.status(200).json(data);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
}
