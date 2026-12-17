/*
 * 示範數據產生器 — 用固定 seed 隨機生成「形狀同真實數據一樣」嘅合成數據。
 *
 * ⚠ 呢啲數字全部係虛構嘅，只係用嚟：
 *   1. 喺未連到真實數據源之前睇到介面點樣運作；
 *   2. 做自動測試。
 * meta.mode = 'demo'，介面會永久顯示「示範數據」橫額，唔可以當真實市場參考。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./config.js'));
  else { root.MF = root.MF || {}; root.MF.demo = factory(root.MF.config); }
})(typeof self !== 'undefined' ? self : this, function (config) {
  'use strict';

  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function normal(r) {
    var u = 0, v = 0;
    while (u === 0) u = r();
    while (v === 0) v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  function iso(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function ms(s) { var p = s.split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
  var DAY = 86400000;

  /** 最近一個已公佈嘅 CFTC 報告日（星期二；星期五公佈 → 報告日 + 3 日 ≤ 今日） */
  function latestCotTuesday(today) {
    var t = ms(today);
    for (var i = 0; i < 14; i++) {
      var d = t - i * DAY, dt = new Date(d);
      if (dt.getUTCDay() === 2 && d + 3 * DAY <= t) return d;
    }
    return t;
  }
  function lastWeekdayBefore(today) {
    var t = ms(today) - DAY;
    while ([0, 6].indexOf(new Date(t).getUTCDay()) >= 0) t -= DAY;
    return t;
  }

  var PX0 = { ES: 6000, NQ: 21000, RTY: 2200, YM: 44000, ZT: 103.6, ZF: 108.5, ZN: 111, TN: 115, ZB: 117, UB: 123,
              GC: 2700, SI: 31, PL: 980, PA: 980, HG: 4.3, CL: 70, NG: 3.2, DX: 106, '6E': 1.05, '6J': 0.0066,
              '6B': 1.26, '6S': 1.12, '6C': 0.71, '6A': 0.63, '6M': 0.049, '6N': 0.57, BTC: 95000, ETH: 3400 };
  var WVOL = { ES: .022, NQ: .028, RTY: .03, YM: .02, ZT: .0012, ZF: .0035, ZN: .0055, TN: .0065, ZB: .0095, UB: .011,
               GC: .02, SI: .04, PL: .035, PA: .045, HG: .03, CL: .04, NG: .07, DX: .012, '6E': .013, '6J': .016,
               '6B': .014, '6S': .014, '6C': .01, '6A': .014, '6M': .02, '6N': .015, BTC: .08, ETH: .1 };
  var OI0 = { ES: 2.0e6, NQ: 2.8e5, RTY: 4.8e5, YM: 9e4, ZT: 4.2e6, ZF: 5.5e6, ZN: 4.8e6, TN: 2.2e6, ZB: 1.5e6, UB: 1.4e6,
              GC: 5e5, SI: 1.5e5, PL: 8e4, PA: 2.5e4, HG: 2.5e5, CL: 1.8e6, NG: 1.5e6, DX: 4e4, '6E': 7e5, '6J': 2.5e5,
              '6B': 2.2e5, '6S': 5e4, '6C': 1.8e5, '6A': 1.7e5, '6M': 2.7e5, '6N': 2.5e4, BTC: 2.5e4, ETH: 1e4 };
  // 對沖基金淨持倉（佔未平倉比例）嘅長期中位
  var MU_LEV = { ES: -.03, NQ: .02, RTY: -.05, YM: -.03, ZT: -.12, ZF: -.15, ZN: -.10, TN: -.10, ZB: -.12, UB: -.05,
                 GC: .30, SI: .20, PL: .20, PA: 0, HG: .10, CL: .08, NG: -.05, DX: .15, '6E': .05, '6J': -.15,
                 '6B': .10, '6S': -.10, '6C': -.10, '6A': -.08, '6M': .15, '6N': -.05, BTC: -.10, ETH: -.10 };
  var MU_AM = { ES: .12, NQ: .10, RTY: .06, YM: .08, ZT: .15, ZF: .18, ZN: .14, TN: .12, ZB: .12, UB: .08,
                DX: .02, '6E': .02, '6J': .02, '6B': .02, '6S': .02, '6C': .02, '6A': .02, '6M': .02, '6N': .02, BTC: .05, ETH: .03 };
  // 示範「劇情」：最近 8 週，對沖基金由美股、美元轉向黃金、白銀、加密、歐元
  var STORY_NET = { ES: -.007, NQ: -.004, RTY: -.003, DX: -.006, '6J': -.003, GC: .012, SI: .006, BTC: .010, '6E': .004, CL: -.002 };
  var STORY_PX = { ES: -.006, NQ: -.007, GC: .010, SI: .014, BTC: .02, DX: -.003, '6E': .003 };

  var ETF0 = { SPY: 600, QQQ: 520, IWM: 230, VGK: 70, EWJ: 70, MCHI: 55, EWH: 18, INDA: 55, EWY: 65, EEM: 45,
               SHY: 82, IEF: 95, TLT: 88, TIP: 107, LQD: 108, HYG: 79, EMB: 90, GLD: 250, SLV: 28, CPER: 28, USO: 72,
               DBC: 22, UUP: 28, FXE: 105, FXY: 62, IBIT: 55, ETHA: 25, VNQ: 90, BIL: 91.5 };
  var ETFVOL = { SPY: .0095, QQQ: .012, IWM: .013, VGK: .01, EWJ: .011, MCHI: .016, EWH: .014, INDA: .009, EWY: .015, EEM: .01,
                 SHY: .0008, IEF: .0045, TLT: .008, TIP: .004, LQD: .005, HYG: .003, EMB: .004, GLD: .011, SLV: .02, CPER: .018,
                 USO: .02, DBC: .01, UUP: .0045, FXE: .0045, FXY: .006, IBIT: .03, ETHA: .04, VNQ: .011, BIL: .0001 };
  var ETFV0 = { SPY: 60e6, QQQ: 40e6, IWM: 30e6, VGK: 5e6, EWJ: 6e6, MCHI: 8e6, EWH: 6e6, INDA: 5e6, EWY: 4e6, EEM: 30e6,
                SHY: 3e6, IEF: 7e6, TLT: 40e6, TIP: 3e6, LQD: 25e6, HYG: 30e6, EMB: 5e6, GLD: 9e6, SLV: 25e6, CPER: .5e6, USO: 8e6,
                DBC: 2e6, UUP: 3e6, FXE: .5e6, FXY: .3e6, IBIT: 40e6, ETHA: 8e6, VNQ: 4e6, BIL: 7e6 };
  // 最近 5 個交易日嘅示範異動：價格漂移 / 成交量倍數
  var ETF_STORY = { GLD: { dr: .004, vm: 1.9 }, SLV: { dr: .006, vm: 1.7 }, IBIT: { dr: .012, vm: 1.6 },
                    SPY: { dr: -.003, vm: 1.35 }, QQQ: { dr: -.004, vm: 1.3 }, EWJ: { dr: -.002, vm: 1.1 }, TLT: { dr: .002, vm: 1.2 } };

  function generate(opts) {
    opts = opts || {};
    var today = opts.today || iso(Date.now());
    var r = rng(opts.seed || 20261217);
    var snap = {
      schema: config.SCHEMA,
      meta: {
        mode: 'demo',
        generatedAt: today + 'T00:00:00Z',
        label: '示範數據（虛構，唔係真實市場）',
        sources: Object.keys(config.SOURCES).map(function (id) {
          return { id: id, name: config.SOURCES[id].name, status: 'demo', asOf: null, note: '示範數據，非真實' };
        })
      },
      cot: { markets: [] }, prices: { series: [] }, liquidity: { series: {} }
    };

    /* ---- COT：312 週 ---- */
    var last = latestCotTuesday(today), N = 312, STORY = 8;
    config.MARKETS.forEach(function (cfg) {
      var id = cfg.id, px = PX0[id], oi = OI0[id], vol = WVOL[id];
      var lev = MU_LEV[id], am = MU_AM[id] != null ? MU_AM[id] : null;
      var rows = [];
      for (var i = 0; i < N; i++) {
        var story = i >= N - STORY;
        // 價格：圍繞起始價均值回歸（示範數據唔應該漂移到唔合理嘅水平）
        var drift = 0.03 * Math.log(PX0[id] / px) + (story && STORY_PX[id] ? STORY_PX[id] : 0);
        px = px * Math.exp(drift + vol * normal(r));
        // 未平倉
        oi = Math.max(oi * 0.5, oi * (1 + 0.012 * normal(r)));
        // 持倉（佔 OI 比例）：AR(1) 圍繞中位
        var mu = MU_LEV[id];
        lev = mu + 0.94 * (lev - mu) + 0.011 * normal(r) + (story && STORY_NET[id] ? STORY_NET[id] : 0);
        var row = { d: iso(last - (N - 1 - i) * 7 * DAY), oi: Math.round(oi), px: +px.toPrecision(6) };
        row.lev = split(oi, lev, 0.30);
        if (cfg.report === 'tff' && am != null) {
          var mua = MU_AM[id];
          am = mua + 0.95 * (am - mua) + 0.008 * normal(r) - 0.15 * (STORY_NET[id] && story ? STORY_NET[id] : 0);
          row.am = split(oi, am, 0.36);
          row.dl = split(oi, -(lev + am) * 0.8 + 0.01 * normal(r), 0.42);
        } else {
          row.am = null;
          row.dl = split(oi, -lev * 0.9 + 0.01 * normal(r), 0.42);
        }
        rows.push(row);
      }
      snap.cot.markets.push({ id: id, label: id + '（示範）', rows: rows });
    });
    function split(oi, net, grossMin) {
      var gross = Math.max(grossMin, Math.abs(net) + 0.06);
      var lg = oi * (gross / 2 + net / 2), sh = oi * (gross / 2 - net / 2);
      return [Math.round(lg), Math.round(sh)];
    }

    /* ---- ETF：約 420 個交易日 ---- */
    var endDay = lastWeekdayBefore(today), days = [];
    for (var t = endDay; days.length < 420; t -= DAY) {
      var wd = new Date(t).getUTCDay();
      if (wd !== 0 && wd !== 6) days.unshift(t);
    }
    config.ASSETS.forEach(function (a) {
      var p = ETF0[a.sym], v0 = ETFV0[a.sym], vol = ETFVOL[a.sym], st = ETF_STORY[a.sym];
      var s = { sym: a.sym, currency: 'USD', t: [], h: [], l: [], c: [], v: [], adj: [] };
      days.forEach(function (d, i) {
        var story = st && i >= days.length - 5;
        var ret = 0.0003 + vol * normal(r) + (story ? st.dr : 0);
        var open = p, close = p * Math.exp(ret);
        var hi = Math.max(open, close) * (1 + Math.abs(normal(r)) * vol * 0.4);
        var lo = Math.min(open, close) * (1 - Math.abs(normal(r)) * vol * 0.4);
        // 劇情：升市收近高位、跌市收近低位 → CMF 偏強／偏弱
        if (story && st.dr > 0) close = Math.min(hi, lo + (hi - lo) * 0.85);
        if (story && st.dr < 0) close = Math.max(lo, lo + (hi - lo) * 0.2);
        p = close;
        var vm = Math.exp(0.25 * normal(r)) * (story ? st.vm : 1);
        s.t.push(iso(d));
        s.h.push(+hi.toPrecision(6)); s.l.push(+lo.toPrecision(6)); s.c.push(+close.toPrecision(6));
        s.adj.push(+close.toPrecision(6)); s.v.push(Math.round(v0 * vm));
      });
      snap.prices.series.push(s);
    });

    /* ---- 流動性 ---- */
    function weekly(n, f) {
      var out = [], lastW = ms(today);
      while (new Date(lastW).getUTCDay() !== 3) lastW -= DAY;
      if (lastW > ms(today)) lastW -= 7 * DAY;
      for (var i = 0; i < n; i++) out.push([iso(lastW - (n - 1 - i) * 7 * DAY), +f(i, n).toFixed(1)]);
      return out;
    }
    function daily(n, f) {
      var out = [], lastD = lastWeekdayBefore(today);
      for (var i = 0; i < n; i++) out.push([iso(lastD - (n - 1 - i) * DAY), +f(i, n).toFixed(1)]);
      return out;
    }
    var L = snap.liquidity.series;
    L.mmf_retail = { zh: '零售貨幣基金', src: '示範', unit: 'USD bn',
      points: weekly(312, function (i, n) { return 1000 + 1450 * Math.pow(i / n, 1.4) + 20 * normal(r); }) };
    L.mmf_total = { zh: '貨幣基金總資產（季度）', src: '示範', unit: 'USD bn',
      points: (function () {
        var out = [], d = new Date(ms(today)); d.setUTCDate(1); d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3 - 3);   // 上一個季度初
        for (var i = 23; i >= 0; i--) {
          var q = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3 * i, 1));
          out.push([iso(q.getTime()), +(4300 + 4100 * Math.pow((23 - i) / 23, 1.3) + 40 * normal(r)).toFixed(1)]);
        }
        return out;
      })() };
    L.fed_assets = { zh: '聯儲局總資產', src: '示範', unit: 'USD bn',
      points: weekly(312, function (i, n) { var x = i / n; return 8800 - 2400 * Math.min(1, x * 1.6) + 150 * Math.max(0, x - .8) + 10 * normal(r); }) };
    L.tga = { zh: '財政部 TGA 帳戶', src: '示範', unit: 'USD bn',
      points: weekly(312, function (i) { return 600 + 250 * Math.sin(i / 7) + 40 * normal(r); }) };
    L.rrp = { zh: '隔夜逆回購 RRP', src: '示範', unit: 'USD bn',
      points: daily(1500, function (i, n) { return Math.max(5, 2200 * Math.pow(1 - i / n, 1.8) + 20 * normal(r)); }) };
    L.stable = { zh: '穩定幣總供應', src: '示範', unit: 'USD bn',
      points: daily(1500, function (i, n) { return 130 + 160 * Math.pow(i / n, 1.5) + 1.2 * normal(r) + (i > n - 28 ? (i - (n - 28)) * 0.35 : 0); }) };

    snap.meta.sources.forEach(function (s) {
      if (s.id === 'cftc') s.asOf = iso(last);
      if (s.id === 'yahoo') s.asOf = iso(endDay);
      if (s.id === 'fred' || s.id === 'defillama') s.asOf = iso(endDay);
    });
    return snap;
  }

  return { generate: generate };
});
