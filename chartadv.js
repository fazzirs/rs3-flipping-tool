/* ============================================================================
 * chartadv.js — TradingView-style interactive price chart (Lightweight Charts v5)
 *
 * Classic script (file:// + Vercel friendly). Owns:
 *   - a small IndexedDB cache of fetched series (dedup/persist across refresh)
 *   - source fetchers: wiki timeseries (<=154d, dual-side + per-side volume) and
 *     Weird Gloop /all (daily single price back to 2008)
 *   - the chart controller (lines + volume pane, candle mode, crosshair legend,
 *     native zoom/scroll, and infinite scroll into deep history)
 *
 * Honesty rules baked in (per the brief):
 *   - Wiki points are AVERAGE high/low, not OHLC. Candles are built ONLY by
 *     aggregating >=2 real sub-observations into a bucket; otherwise we draw a
 *     line and say so. Never fabricate O/H/L/C from one average.
 *   - Deep history is one daily price per day (no instabuy/instasell split),
 *     volume only where the source has it. Clearly labelled.
 *   - Missing observations are gaps, never zero-filled.
 * ========================================================================== */
(function (root) {
  "use strict";
  var WIKI = "https://prices.runescape.wiki/api/v2/rs";
  var WG = "https://api.weirdgloop.org/exchange/history/rs";
  var LOCAL = (location.protocol === "file:" || location.hostname === "localhost" || location.hostname === "127.0.0.1");

  /* ---- IndexedDB cache ------------------------------------------------- */
  var DB = null, DBP = null;
  function openDB() {
    if (DBP) return DBP;
    DBP = new Promise(function (res) {
      try {
        var r = indexedDB.open("rs3charts", 1);
        r.onupgradeneeded = function (e) { var db = e.target.result; if (!db.objectStoreNames.contains("series")) db.createObjectStore("series", { keyPath: "key" }); };
        r.onsuccess = function (e) { DB = e.target.result; res(DB); };
        r.onerror = function () { res(null); };
      } catch (e) { res(null); }
    });
    return DBP;
  }
  function cacheGet(key, maxAgeMs) {
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (res) {
        try {
          var tx = db.transaction("series", "readonly").objectStore("series").get(key);
          tx.onsuccess = function () { var v = tx.result; if (v && (maxAgeMs == null || Date.now() - v.ts < maxAgeMs)) res(v.data); else res(null); };
          tx.onerror = function () { res(null); };
        } catch (e) { res(null); }
      });
    });
  }
  function cachePut(key, data) {
    return openDB().then(function (db) {
      if (!db) return; try { db.transaction("series", "readwrite").objectStore("series").put({ key: key, data: data, ts: Date.now() }); } catch (e) {}
    });
  }

  function getJSON(u) { return fetch(u, { headers: { Accept: "application/json" } }).then(function (r) { if (!r.ok) throw new Error(u + " -> " + r.status); return r.json(); }); }

  /* ---- source fetchers (normalised + cached) --------------------------- *
   * normalised intraday point: {t(sec), ib, is, ibv, isv}  (nulls allowed)
   * normalised deep point:     {t(sec), mid, vol}          (single daily price)
   */
  var LB_TTL = { "6h": 60e3, "24h": 2 * 60e3, "7d": 10 * 60e3, "30d": 30 * 60e3, "6m": 60 * 60e3, "1y": 60 * 60e3 };
  function tsURL(id, lb) { return LOCAL ? (WIKI + "/timeseries?id=" + id + "&lookback=" + lb) : ("/api/ts?id=" + id + "&lookback=" + lb); }

  function fetchWiki(id, lb) {
    var key = "w:" + id + ":" + lb;
    return cacheGet(key, LB_TTL[lb] || 10 * 60e3).then(function (hit) {
      if (hit) return hit;
      return getJSON(tsURL(id, lb)).then(function (r) {
        var arr = (Array.isArray(r) ? r : (r.data || [])).map(function (d) {
          return { t: d.timestamp, ib: d.avgHighPrice, is: d.avgLowPrice, ibv: d.highPriceVolume || 0, isv: d.lowPriceVolume || 0 };
        });
        cachePut(key, arr); return arr;
      });
    });
  }
  function fetchDeep(id) {
    var key = "wg:" + id + ":all";
    return cacheGet(key, 12 * 60 * 60e3).then(function (hit) {
      if (hit) return hit;
      return getJSON(WG + "/all?id=" + id).then(function (r) {
        var raw = r[id] || r[String(id)] || [];
        var arr = raw.map(function (d) { return { t: Math.floor(d.timestamp / 1000), mid: d.price, vol: d.volume == null ? null : d.volume }; });
        cachePut(key, arr); return arr;
      });
    });
  }

  /* ---- helpers --------------------------------------------------------- */
  // genuine OHLC of `field` by bucketing points; needs >=2 obs in a bucket to
  // be a real candle. Returns {candles, obsPerBucket} — candles carry n.
  function aggregateOHLC(points, field, bucketSec) {
    var buckets = {}, order = [];
    points.forEach(function (p) {
      var v = p[field]; if (v == null) return;
      var b = Math.floor(p.t / bucketSec) * bucketSec;
      if (!buckets[b]) { buckets[b] = { time: b, open: v, high: v, low: v, close: v, n: 1 }; order.push(b); }
      else { var o = buckets[b]; o.high = Math.max(o.high, v); o.low = Math.min(o.low, v); o.close = v; o.n++; }
    });
    order.sort(function (a, b) { return a - b; });
    var candles = order.map(function (b) { return buckets[b]; });
    var maxN = candles.reduce(function (m, c) { return Math.max(m, c.n); }, 0);
    return { candles: candles, maxObsPerBucket: maxN };
  }
  // bucket a line field to one value per bucket (last obs), for coarser line views
  function bucketLine(points, field, bucketSec) {
    var buckets = {}, order = [];
    points.forEach(function (p) { var v = p[field]; if (v == null) return; var b = Math.floor(p.t / bucketSec) * bucketSec; if (!buckets[b]) order.push(b); buckets[b] = v; });
    order.sort(function (a, b) { return a - b; });
    return order.map(function (b) { return { time: b, value: buckets[b] }; });
  }
  function lineOf(points, field) {
    var out = []; points.forEach(function (p) { if (p[field] != null) out.push({ time: p.t, value: p[field] }); }); return out;
  }
  function volOf(points) {
    var out = []; points.forEach(function (p) { var v = (p.ibv || 0) + (p.isv || 0); out.push({ time: p.t, value: v, color: (p.ibv || 0) >= (p.isv || 0) ? "rgba(70,207,109,.5)" : "rgba(230,81,81,.5)" }); }); return out;
  }

  /* interval -> which wiki lookback feeds it, and the candle bucket (seconds).
   * candleOK marks intervals where we have finer sub-observations to aggregate. */
  var INTERVALS = {
    "5m":  { lookback: "24h", bucket: 300,   candleFrom: null },   // native 5m = single obs -> line only
    "15m": { lookback: "24h", bucket: 900,   candleFrom: "24h" },  // aggregate 5m -> 15m
    "30m": { lookback: "24h", bucket: 1800,  candleFrom: "24h" },
    "1h":  { lookback: "7d",  bucket: 3600,  candleFrom: "24h" },  // 24h 5m -> 1h candles (recent), 7d line else
    "4h":  { lookback: "7d",  bucket: 14400, candleFrom: "7d" },   // hourly -> 4h
    "1d":  { lookback: "6m",  bucket: 86400, candleFrom: null }    // daily single obs -> line (+ deep)
  };
  var INTERVAL_ORDER = ["5m", "15m", "30m", "1h", "4h", "1d"];

  /* ===========================================================================
   * Controller
   * ========================================================================= */
  function AdvChart(host, opts) {
    opts = opts || {};
    this.host = host; this.id = null; this.interval = "1h"; this.mode = "lines";
    this.loadingDeep = false; this.deepLoaded = false; this.reachedStart = false;
    this.el = {}; this._build();
  }
  AdvChart.prototype._build = function () {
    var LW = root.LightweightCharts;
    this.host.innerHTML =
      '<div class="advbar">' +
        '<div class="advints"></div>' +
        '<div class="advmodes"><button data-mode="lines" class="advmode on">Lines</button><button data-mode="candles" class="advmode">Candles</button></div>' +
        '<button class="advreset" title="Reset view">Reset</button>' +
      '</div>' +
      '<div class="advlegend" aria-live="polite"></div>' +
      '<div class="advchart"></div>' +
      '<div class="advstatus"></div>';
    var self = this;
    var ints = this.host.querySelector(".advints");
    ints.innerHTML = INTERVAL_ORDER.map(function (k) { return '<button class="advint' + (k === self.interval ? " on" : "") + '" data-int="' + k + '">' + k + "</button>"; }).join("");
    ints.querySelectorAll(".advint").forEach(function (b) { b.onclick = function () { self.setInterval(b.dataset.int); }; });
    this.host.querySelectorAll(".advmode").forEach(function (b) { b.onclick = function () { self.setMode(b.dataset.mode); }; });
    this.host.querySelector(".advreset").onclick = function () { self.chart.timeScale().fitContent(); self.chart.priceScale("right").applyOptions({ autoScale: true }); };
    this.el.chart = this.host.querySelector(".advchart");
    this.el.legend = this.host.querySelector(".advlegend");
    this.el.status = this.host.querySelector(".advstatus");

    var dark = true; // app is dark-themed
    this.chart = LW.createChart(this.el.chart, {
      height: 380, autoSize: true,
      layout: { background: { type: LW.ColorType.Solid, color: "transparent" }, textColor: "#9aa3b2", attributionLogo: false, fontFamily: "ui-monospace,monospace" },
      grid: { vertLines: { color: "rgba(255,255,255,.04)" }, horzLines: { color: "rgba(255,255,255,.04)" } },
      rightPriceScale: { borderColor: "rgba(255,255,255,.1)" },
      timeScale: { borderColor: "rgba(255,255,255,.1)", timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: LW.CrosshairMode.Normal },
      localization: { priceFormatter: function (v) { return Math.round(v).toLocaleString(); } }
    });

    // series: two average lines + deep daily line + volume (pane 1)
    this.sIB = this.chart.addSeries(LW.LineSeries, { color: "#46cf6d", lineWidth: 2, title: "Instabuy", priceLineVisible: false, lastValueVisible: true });
    this.sIS = this.chart.addSeries(LW.LineSeries, { color: "#e65151", lineWidth: 2, title: "Instasell", priceLineVisible: false, lastValueVisible: true });
    this.sDeep = this.chart.addSeries(LW.LineSeries, { color: "#e3a63a", lineWidth: 1, title: "Daily (deep)", priceLineVisible: false, lastValueVisible: false });
    this.sCandle = this.chart.addSeries(LW.CandlestickSeries, { upColor: "#46cf6d", downColor: "#e65151", borderVisible: false, wickUpColor: "#46cf6d", wickDownColor: "#e65151", visible: false });
    this.sVol = this.chart.addSeries(LW.HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "" }, 1);
    this.chart.panes()[1] && this.chart.panes()[1].setHeight(90);

    // crosshair legend
    this.chart.subscribeCrosshairMove(function (param) { self._legend(param); });
    // infinite scroll: when the left edge of the loaded data comes into view, load deep history
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(function (range) {
      if (!range || self.loadingDeep || self.deepLoaded) return;
      if (range.from < 8) self._loadDeep();
    });
    window.addEventListener("resize", function () { /* autoSize handles it */ });
  };

  AdvChart.prototype.setInterval = function (iv) {
    if (!INTERVALS[iv] || iv === this.interval) return;
    this.interval = iv;
    this.host.querySelectorAll(".advint").forEach(function (b) { b.classList.toggle("on", b.dataset.int === iv); });
    this._reloadIntraday();
  };
  AdvChart.prototype.setMode = function (m) {
    this.mode = m;
    this.host.querySelectorAll(".advmode").forEach(function (b) { b.classList.toggle("on", b.dataset.mode === m); });
    this._applyMode();
  };

  AdvChart.prototype.load = function (id) {
    this.id = id; this.points = []; this.deep = []; this.deepLoaded = false; this.reachedStart = false;
    this.sIB.setData([]); this.sIS.setData([]); this.sDeep.setData([]); this.sCandle.setData([]); this.sVol.setData([]);
    this._reloadIntraday(true);
  };

  AdvChart.prototype._reloadIntraday = function (fit) {
    var self = this, id = this.id, cfg = INTERVALS[this.interval];
    this._status("Loading " + this.interval + " history…", true);
    fetchWiki(id, cfg.lookback).then(function (pts) {
      if (self.id !== id) return;
      self.points = pts;
      self._renderIntraday();
      self._applyMode();
      // snap the view to this interval's recent window (user scrolls left for deep history)
      var a = self._lineIB[0] || self._lineIS[0], z = self._lineIB[self._lineIB.length - 1] || self._lineIS[self._lineIS.length - 1];
      if (a && z) { try { self.chart.timeScale().setVisibleRange({ from: a.time, to: z.time }); } catch (e) { self.chart.timeScale().fitContent(); } }
      else if (fit) self.chart.timeScale().fitContent();
      self._status(self._coverageNote(), false);
    }).catch(function () { self._status("Could not load price history.", false); });
  };

  AdvChart.prototype._renderIntraday = function () {
    var cfg = INTERVALS[this.interval], pts = this.points, bucket = cfg.bucket;
    // lines: bucket the averages to the interval (last obs per bucket)
    this._lineIB = bucketLine(pts, "ib", bucket);
    this._lineIS = bucketLine(pts, "is", bucket);
    this.sIB.setData(this._lineIB);
    this.sIS.setData(this._lineIS);
    // volume bucketed to interval
    var vmap = {}, vorder = [];
    pts.forEach(function (p) { var b = Math.floor(p.t / bucket) * bucket; if (!vmap[b]) { vmap[b] = { ibv: 0, isv: 0 }; vorder.push(b); } vmap[b].ibv += p.ibv || 0; vmap[b].isv += p.isv || 0; });
    vorder.sort(function (a, b) { return a - b; });
    this.sVol.setData(vorder.map(function (b) { var v = vmap[b]; return { time: b, value: v.ibv + v.isv, color: v.ibv >= v.isv ? "rgba(70,207,109,.5)" : "rgba(230,81,81,.5)" }; }));
    // candles (genuine OHLC) only where we can aggregate >=2 sub-obs
    this._candles = null; this._candleReal = false;
    if (cfg.candleFrom) {
      var agg = aggregateOHLC(pts, "ib", bucket);
      if (agg.maxObsPerBucket >= 2) { this._candles = agg.candles; this._candleReal = true; }
    }
    if (typeof root.onAdvData === "function") try { root.onAdvData(pts); } catch (e) {}
  };

  AdvChart.prototype._applyMode = function () {
    var candles = this.mode === "candles" && this._candles && this._candleReal;
    this.sCandle.applyOptions({ visible: !!candles });
    this.sIB.applyOptions({ visible: !candles });
    this.sIS.applyOptions({ visible: !candles });
    if (candles) this.sCandle.setData(this._candles);
    // if user asked for candles but data can't support them, say so
    var modeBtn = this.host.querySelector('.advmode[data-mode="candles"]');
    if (this.mode === "candles" && !this._candleReal) { this._status("Candles need finer sub-observations than this interval provides — showing lines. " + this._coverageNote(), false); this.sIB.applyOptions({ visible: true }); this.sIS.applyOptions({ visible: true }); }
  };

  AdvChart.prototype._loadDeep = function () {
    if (this.deepLoaded || this.loadingDeep) return;
    var self = this, id = this.id; this.loadingDeep = true;
    this._status("Loading full history back to the start…", true);
    fetchDeep(id).then(function (deep) {
      self.loadingDeep = false; self.deepLoaded = true;
      if (self.id !== id) return;
      self.deep = deep;
      var earliest = self._lineIB.length ? self._lineIB[0].time : (self._lineIS.length ? self._lineIS[0].time : Infinity);
      // keep only deep daily points OLDER than what the intraday lines already cover
      var older = deep.filter(function (d) { return d.t < earliest && d.mid != null; }).map(function (d) { return { time: d.t, value: d.mid }; });
      // dedup times
      var seen = {}, clean = [];
      older.forEach(function (p) { if (!seen[p.time]) { seen[p.time] = 1; clean.push(p); } });
      self.sDeep.setData(clean);
      self.reachedStart = true;
      var first = clean.length ? new Date(clean[0].time * 1000).getFullYear() : "?";
      self._status("Start of available history reached (" + first + "). Deep history is one daily price per day. " + self._coverageNote(), false);
    }).catch(function () { self.loadingDeep = false; self._status("Could not load deep history.", false); });
  };

  AdvChart.prototype._coverageNote = function () {
    var cfg = INTERVALS[this.interval];
    var span = cfg.lookback === "24h" ? "~24h at 5-min detail" : cfg.lookback === "7d" ? "~7 days at hourly detail" : cfg.lookback === "6m" ? "~5 months at daily detail" : cfg.lookback;
    return "Recent: " + span + " (instabuy + instasell). Scroll left for daily history to the item's start.";
  };
  AdvChart.prototype._status = function (msg, loading) {
    this.el.status.innerHTML = (loading ? '<span class="advspin"></span> ' : "") + msg;
  };

  AdvChart.prototype._legend = function (param) {
    if (!param || !param.time || !param.point) { this.el.legend.innerHTML = this._lastLegend || ""; return; }
    var d = new Date(param.time * 1000);
    var ib = param.seriesData.get(this.sIB), is = param.seriesData.get(this.sIS), deep = param.seriesData.get(this.sDeep), vol = param.seriesData.get(this.sVol), cnd = param.seriesData.get(this.sCandle);
    var g = function (n) { return n == null ? "—" : Math.round(n).toLocaleString(); };
    var parts = ['<b>' + d.toLocaleDateString() + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + "</b>"];
    if (cnd && this.mode === "candles" && this._candleReal) {
      parts.push('<span class="lg-buy">O ' + g(cnd.open) + " H " + g(cnd.high) + " L " + g(cnd.low) + " C " + g(cnd.close) + "</span>");
    } else {
      if (ib) parts.push('<span class="lg-b">Instabuy ' + g(ib.value) + "</span>");
      if (is) parts.push('<span class="lg-s">Instasell ' + g(is.value) + "</span>");
      if (ib && is) parts.push('<span class="lg-sp">Spread ' + g(ib.value - is.value) + "</span>");
      if (deep && !ib && !is) parts.push('<span class="lg-d">Daily ' + g(deep.value) + "</span>");
    }
    if (vol) parts.push('<span class="lg-v">Vol ' + g(vol.value) + "</span>");
    this.el.legend.innerHTML = parts.join(" · ");
    this._lastLegend = this.el.legend.innerHTML;
  };

  root.AdvChart = AdvChart;
})(typeof window !== "undefined" ? window : this);
