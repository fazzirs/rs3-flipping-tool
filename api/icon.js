// Cached image proxy for RuneScape Wiki item icons.
// Fetches each icon once (following the Special:FilePath redirect), caches it at
// Vercel's edge, and serves it same-origin so there's no cross-origin connection
// or redirect per icon. Falls back to a redirect if the proxy fetch fails.
export default async function handler(req, res) {
  const f = String(req.query.f || "");
  // allow typical wiki filename chars only
  if (!f || f.length > 120 || !/^[\w%.\-'()+,!]+$/.test(f)) {
    res.status(400).json({ error: "bad filename" });
    return;
  }
  const upstream = "https://runescape.wiki/w/Special:FilePath/" + f;
  try {
    const r = await fetch(upstream, {
      headers: {
        "User-Agent": "Mozilla/5.0 (rs3-flipping-tool; github.com/fazzirs)",
        "Accept": "image/avif,image/webp,image/png,image/*,*/*"
      }
    });
    if (!r.ok) { res.setHeader("Location", upstream); res.status(302).end(); return; }
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader("Content-Type", r.headers.get("content-type") || "image/png");
    // images never change -> cache hard at the browser and the edge
    res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
    res.status(200).send(buf);
  } catch (e) {
    res.setHeader("Location", upstream);
    res.status(302).end();
  }
}
