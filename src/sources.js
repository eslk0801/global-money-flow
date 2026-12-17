/*
 * 真實數據源嘅「純解析層」— 冇網絡、冇檔案 I/O，所以可以用固定樣本做單元測試。
 * 抓取（HTTP、重試、寫檔）喺 scripts/fetch-data.mjs。
 *
 *   CFTC Socrata（publicreporting.cftc.gov）→ parseCotRows / groupCotByCode
 *   Yahoo Finance chart v8               → parseYahooChart
 *   Stooq 日線 CSV（Yahoo 失敗時嘅後備）   → parseStooqCsv
 *   FRED fredgraph.csv                   → parseFredCsv
 *   DefiLlama stablecoincharts/all       → parseStablecoins
 *
 * ⚠ 呢度嘅欄位名同回應格式，係按各來源公開文件寫嘅。冇連到真實 API 之前，未經真實回應驗證；
 *   所以解析器一律「寧願報錯，都唔好靜靜雞估」：欄位搵唔到會列出實際見到嘅欄位，方便人手修正。
 *
 * UMD：瀏覽器 window.MF.sources；Node require()。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./config.js'));
  else { root.MF = root.MF || {}; root.MF.sources = factory(root.MF.config); }
})(typeof self !== 'undefined' ? self : this, function (config) {
  'use strict';

  /* ---------- 常數 ---------- */
  // Socrata dataset id（Futures Only）。可以用 fetch-data.mjs 嘅 --tff-dataset / --disagg-dataset 覆蓋。
  var COT_DATASETS = { tff: 'gpe5-46if', disagg: '72hh-3qpy' };
  var HOSTS = {
    cftc: 'https://publicreporting.cftc.gov',
    yahoo: 'https://query1.finance.yahoo.com',
    stooq: 'https://stooq.com',
    fred: 'https://fred.stlouisfed.org',
    defillama: 'https://stablecoins.llama.fi'
  };

  /* ---------- 小工具 ---------- */
  function num(x) {
    if (x == null || x === '') return null;
    var n = typeof x === 'number' ? x : Number(String(x).replace(/,/g, '').trim());
    return isFinite(n) ? n : null;
  }
  function isoDate(s) { var m = /^(\d{4}-\d{2}-\d{2})/.exec(String(s == null ? '' : s)); return m ? m[1] : null; }
  function unixToDate(sec, offsetSec) { return new Date((Number(sec) + (offsetSec || 0)) * 1000).toISOString().slice(0, 10); }
  function dayMs(s) { var p = s.split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
  function dayDiff(a, b) { return Math.round((dayMs(b) - dayMs(a)) / 86400000); }
  function addDays(s, n) { return new Date(dayMs(s) + n * 86400000).toISOString().slice(0, 10); }
  function sample(arr, n) { return arr.slice(0, n).join(', ') + (arr.length > n ? ' …' : ''); }

  /* ================= CFTC ================= */
  /** 喺一堆欄位名入面，按優先次序搵第一個符合 pattern 嘅 */
  function findKey(keys, patterns) {
    for (var i = 0; i < patterns.length; i++) {
      for (var j = 0; j < keys.length; j++) if (patterns[i].test(keys[j])) return keys[j];
    }
    return null;
  }

  /*
   * 欄位對應。TFF（金融期貨）：lev = Leveraged Funds、am = Asset Manager、dl = Dealer。
   * Disaggregated（商品）：lev = Managed Money、dl = Producer/Merchant；冇 am。
   * pattern 容許有／冇 _all 後綴，因為 Socrata 版同 CSV 版欄名略有出入。
   */
  var COT_MAP = {
    tff: {
      lev: [/^lev_money_positions_long(_all)?$/, /^lev_money_positions_short(_all)?$/],
      am: [/^asset_mgr_positions_long(_all)?$/, /^asset_mgr_positions_short(_all)?$/],
      dl: [/^dealer_positions_long(_all)?$/, /^dealer_positions_short(_all)?$/]
    },
    disagg: {
      lev: [/^m_money_positions_long(_all)?$/, /^m_money_positions_short(_all)?$/],
      am: null,
      dl: [/^prod_merc_positions_long(_all)?$/, /^prod_merc_positions_short(_all)?$/]
    }
  };

  /**
   * 由資料列嘅欄位名搵出需要嘅欄位。搵唔到 lev / 日期 / 未平倉 就報錯（附實際欄位列表）。
   * 返回 { date, code, name, oi, lev:[kl,ks], am:[kl,ks]|null, dl:[kl,ks]|null }
   */
  function resolveCotFields(keys, report) {
    var map = COT_MAP[report];
    if (!map) throw new Error('CFTC：未知報告類型 ' + report);
    var f = {
      date: findKey(keys, [/^report_date_as_yyyy_mm_dd$/, /^report_date_as_/, /^report_date/, /^as_of_date_in_form_yyyy_mm_dd$/]),
      code: findKey(keys, [/^cftc_contract_market_code$/, /^cftc_market_code$/]),
      name: findKey(keys, [/^market_and_exchange_names$/, /^contract_market_name$/]),
      oi: findKey(keys, [/^open_interest_all$/, /^open_interest/])
    };
    function pair(p) {
      if (!p) return null;
      var l = findKey(keys, [p[0]]), s = findKey(keys, [p[1]]);
      return l && s ? [l, s] : null;
    }
    f.lev = pair(map.lev);
    f.am = pair(map.am);
    f.dl = pair(map.dl);
    var missing = [];
    if (!f.date) missing.push('報告日期');
    if (!f.oi) missing.push('未平倉合約');
    if (!f.lev) missing.push(report === 'tff' ? 'Leveraged Funds 長／短倉' : 'Managed Money 長／短倉');
    if (missing.length) {
      throw new Error('CFTC（' + report + '）：搵唔到欄位「' + missing.join('、') + '」。回應入面實際見到嘅欄位：' + sample(keys.slice().sort(), 40));
    }
    return f;
  }

  /**
   * 將 Socrata 回傳嘅資料列轉做內部格式。
   * 返回 { fields, byCode: { code: [{d, oi, lev, am, dl}] }, names: {code: name}, skipped }
   * 每個 code 嘅列按日期遞增、同一日只留最後一列。
   */
  function parseCotRows(rows, report) {
    if (!Array.isArray(rows)) throw new Error('CFTC：回應唔係陣列（可能係錯誤訊息：' + JSON.stringify(rows).slice(0, 120) + '）');
    var out = { fields: null, byCode: {}, names: {}, skipped: 0 };
    if (!rows.length) return out;
    var keySet = {};
    rows.slice(0, 50).forEach(function (r) { Object.keys(r).forEach(function (k) { keySet[k] = 1; }); });
    var f = out.fields = resolveCotFields(Object.keys(keySet), report);
    var by = {};
    rows.forEach(function (r) {
      var d = isoDate(r[f.date]), oi = num(r[f.oi]);
      var lv = [num(r[f.lev[0]]), num(r[f.lev[1]])];
      var code = f.code ? String(r[f.code] == null ? '' : r[f.code]).trim() : '';
      if (!d || oi == null || lv[0] == null || lv[1] == null) { out.skipped++; return; }
      var pr = function (p) {
        if (!p) return null;
        var a = num(r[p[0]]), b = num(r[p[1]]);
        return a == null || b == null ? null : [a, b];
      };
      var row = { d: d, oi: oi, lev: lv, am: pr(f.am), dl: pr(f.dl) };
      (by[code] = by[code] || {})[d] = row;                  // 同日重覆 → 後者覆蓋
      if (f.name && r[f.name]) out.names[code] = String(r[f.name]);
    });
    Object.keys(by).forEach(function (code) {
      out.byCode[code] = Object.keys(by[code]).sort().map(function (d) { return by[code][d]; });
    });
    return out;
  }

  /** 一個市場最近 oi 同 lev 嘅常識檢查：長短倉唔可以大過未平倉太多（單位錯咗會爆出嚟） */
  function cotSanity(rows) {
    var bad = 0;
    rows.forEach(function (r) { if (r.lev[0] > r.oi * 1.01 || r.lev[1] > r.oi * 1.01 || r.oi <= 0) bad++; });
    return { bad: bad, total: rows.length, ok: rows.length > 0 && bad / rows.length < 0.05 };
  }

  /** 將每個 COT 報告日對應到「該日或之前最近嘅收市價」（最多回望 maxGapDays 日） */
  function attachPrices(cotRows, px, maxGapDays) {
    var gap = maxGapDays == null ? 5 : maxGapDays, j = -1, miss = 0;
    var rows = cotRows.map(function (r) {
      while (px && j + 1 < px.t.length && px.t[j + 1] <= r.d) j++;
      var v = null;
      if (px && j >= 0 && dayDiff(px.t[j], r.d) <= gap) v = px.c[j];
      if (v == null) miss++;
      var o = {}; for (var k in r) o[k] = r[k];
      o.px = v;
      return o;
    });
    return { rows: rows, missing: miss };
  }

  /* ----- Socrata 查詢網址 ----- */
  function socrataUrl(dataset, params, host) {
    var u = (host || HOSTS.cftc) + '/resource/' + dataset + '.json';
    var q = Object.keys(params).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); });
    return u + '?' + q.join('&');
  }
  function sqlStr(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
  /** 按合約代碼（in 清單）查，由 since 起 */
  function cotUrlByCodes(report, codes, since, o) {
    o = o || {};
    var ds = (o.datasets || COT_DATASETS)[report];
    return socrataUrl(ds, {
      '$where': 'cftc_contract_market_code in(' + codes.map(sqlStr).join(',') + ') AND report_date_as_yyyy_mm_dd >= ' + sqlStr(since + 'T00:00:00.000'),
      '$order': 'report_date_as_yyyy_mm_dd',
      '$limit': o.limit || 5000,
      '$offset': o.offset || 0
    });
  }
  /** 代碼查唔到先用：按 market_and_exchange_names LIKE（config.like） */
  function cotUrlByLike(report, like, since, o) {
    o = o || {};
    var ds = (o.datasets || COT_DATASETS)[report];
    return socrataUrl(ds, {
      '$where': 'upper(market_and_exchange_names) like ' + sqlStr(String(like).toUpperCase()) + ' AND report_date_as_yyyy_mm_dd >= ' + sqlStr(since + 'T00:00:00.000'),
      '$order': 'report_date_as_yyyy_mm_dd',
      '$limit': o.limit || 5000,
      '$offset': o.offset || 0
    });
  }

  /* ================= Yahoo Finance ================= */
  function yahooUrl(sym, fromDate, toDate) {
    var p1 = Math.floor(dayMs(fromDate) / 1000), p2 = Math.floor(dayMs(toDate) / 1000) + 86400;
    return HOSTS.yahoo + '/v8/finance/chart/' + encodeURIComponent(sym) +
      '?period1=' + p1 + '&period2=' + p2 + '&interval=1d&includeAdjustedClose=true';
  }

  /** 返回 { sym, currency, t[], h[], l[], c[], v[], adj[] }（日期遞增、冇空值收市價） */
  function parseYahooChart(json, sym) {
    var c = json && json.chart;
    if (!c) throw new Error('Yahoo（' + sym + '）：回應格式唔啱（冇 chart 欄位）');
    if (c.error) throw new Error('Yahoo（' + sym + '）：' + (c.error.description || c.error.code || '未知錯誤'));
    var r = c.result && c.result[0];
    if (!r || !r.timestamp || !r.indicators || !r.indicators.quote || !r.indicators.quote[0]) {
      throw new Error('Yahoo（' + sym + '）：冇價格數據');
    }
    var q = r.indicators.quote[0];
    var adjArr = r.indicators.adjclose && r.indicators.adjclose[0] && r.indicators.adjclose[0].adjclose;
    var off = (r.meta && r.meta.gmtoffset) || 0;
    var out = { sym: sym, currency: (r.meta && r.meta.currency) || null, t: [], h: [], l: [], c: [], v: [], adj: [] };
    var byDate = {};
    for (var i = 0; i < r.timestamp.length; i++) {
      var close = num(q.close && q.close[i]);
      if (close == null) continue;                               // 假期／冇成交嘅 bar
      var d = unixToDate(r.timestamp[i], off);
      var hi = num(q.high && q.high[i]), lo = num(q.low && q.low[i]), vol = num(q.volume && q.volume[i]);
      var adj = adjArr ? num(adjArr[i]) : null;
      byDate[d] = { h: hi == null ? close : hi, l: lo == null ? close : lo, c: close, v: vol == null ? 0 : vol, adj: adj == null ? close : adj };
    }
    Object.keys(byDate).sort().forEach(function (d) {
      var b = byDate[d];
      out.t.push(d); out.h.push(b.h); out.l.push(b.l); out.c.push(b.c); out.v.push(b.v); out.adj.push(b.adj);
    });
    return out;
  }

  /**
   * 美國上市 ETF：如果最後一支日線仲未收市（美東收市 = UTC 21:00 或 20:00，取 21:30 UTC 做保守界線），
   * 就剪走佢，因為盤中嘅成交量只係一部分，會令「成交額 ÷ 60 日均」失真。
   */
  function dropIncompleteUS(series, nowMs) {
    var n = series.t.length;
    if (!n) return series;
    var cutoff = Date.parse(series.t[n - 1] + 'T21:30:00Z');
    if (nowMs < cutoff) ['t', 'h', 'l', 'c', 'v', 'adj'].forEach(function (k) { series[k].pop(); });
    return series;
  }

  /* ================= Stooq（後備） ================= */
  function stooqUrl(sym, fromDate, toDate) {
    // Stooq 美國上市代號：小寫 + .us，例如 spy.us
    return HOSTS.stooq + '/q/d/l/?s=' + encodeURIComponent(sym.toLowerCase().replace(/[^a-z0-9.]/g, '') + '.us') +
      '&d1=' + fromDate.replace(/-/g, '') + '&d2=' + toDate.replace(/-/g, '') + '&i=d';
  }
  function parseStooqCsv(text, sym) {
    var lines = String(text || '').trim().split(/\r?\n/);
    var head = (lines[0] || '').split(',').map(function (s) { return s.trim().toLowerCase(); });
    var ix = { d: head.indexOf('date'), o: head.indexOf('open'), h: head.indexOf('high'), l: head.indexOf('low'), c: head.indexOf('close'), v: head.indexOf('volume') };
    if (ix.d < 0 || ix.c < 0) throw new Error('Stooq（' + sym + '）：回應唔係日線 CSV（開頭：' + lines[0].slice(0, 80) + '）');
    var out = { sym: sym, currency: 'USD', t: [], h: [], l: [], c: [], v: [], adj: [] };
    for (var i = 1; i < lines.length; i++) {
      var p = lines[i].split(','), d = isoDate(p[ix.d]), close = num(p[ix.c]);
      if (!d || close == null) continue;
      var hi = ix.h >= 0 ? num(p[ix.h]) : null, lo = ix.l >= 0 ? num(p[ix.l]) : null, vol = ix.v >= 0 ? num(p[ix.v]) : null;
      out.t.push(d); out.h.push(hi == null ? close : hi); out.l.push(lo == null ? close : lo); out.c.push(close);
      out.v.push(vol == null ? 0 : vol); out.adj.push(close);     // Stooq 冇調整收市價
    }
    return out;
  }

  /* ================= FRED ================= */
  function fredUrl(id, since) {
    return HOSTS.fred + '/graph/fredgraph.csv?id=' + encodeURIComponent(id) + (since ? '&cosd=' + since : '');
  }
  /** 返回 [[date, value], …]（遞增；"." 或空白嘅缺值會略過；只有標題行就返回 []） */
  function parseFredCsv(text, id) {
    var lines = String(text || '').trim().split(/\r?\n/);
    var head = (lines[0] || '').split(',');
    if (!/date/i.test(head[0] || '')) {
      throw new Error('FRED（' + id + '）：回應唔似 CSV 數列（開頭：' + (lines[0] || '').slice(0, 80) + '）');
    }
    // 只有標題行 = 有效但冇數據（例如停更數列、查詢日期喺停更之後）→ 返回 []，由呼叫者決定點處理
    var pts = [];
    for (var i = 1; i < lines.length; i++) {
      var p = lines[i].split(','), d = isoDate(p[0]), v = num(p[1]);
      if (d && v != null) pts.push([d, v]);
    }
    pts.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    return pts;
  }

  /* ================= DefiLlama 穩定幣 ================= */
  function stablecoinUrl() { return HOSTS.defillama + '/stablecoincharts/all'; }
  /** 返回 [[date, 十億美元], …] */
  function parseStablecoins(json) {
    if (!Array.isArray(json)) throw new Error('DefiLlama：回應唔係陣列（' + JSON.stringify(json).slice(0, 100) + '）');
    var pts = [];
    json.forEach(function (x) {
      var tot = null, bag = x && (x.totalCirculatingUSD || null);
      if (bag && typeof bag === 'object') {
        var s = 0, any = false;
        Object.keys(bag).forEach(function (k) { var v = num(bag[k]); if (v != null) { s += v; any = true; } });
        if (any) tot = s;
      }
      if (tot == null && x && x.totalCirculating && num(x.totalCirculating.peggedUSD) != null) tot = num(x.totalCirculating.peggedUSD);
      var sec = num(x && x.date);
      if (tot == null || tot <= 0 || sec == null) return;
      pts.push([unixToDate(sec, 0), tot / 1e9]);
    });
    pts.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    return pts;
  }

  /* ================= 數列處理 ================= */
  function scalePoints(points, scale) {
    return points.map(function (p) { return [p[0], +(p[1] * (scale == null ? 1 : scale)).toFixed(3)]; });
  }
  function trimSince(points, since) { return points.filter(function (p) { return p[0] >= since; }); }
  /** 最新值喺唔喺預期範圍（十億美元）。範圍係用嚟抓「單位錯咗」，唔係統計檢驗。 */
  function checkRange(points, expect) {
    if (!points.length) return { ok: false, last: null, why: '冇數據' };
    var last = points[points.length - 1][1];
    if (!expect) return { ok: true, last: last };
    var ok = last >= expect[0] && last <= expect[1];
    return { ok: ok, last: last, why: ok ? null : '最新值 ' + last.toFixed(1) + ' 十億美元，超出預期範圍 ' + expect[0] + '–' + expect[1] + '，單位可能唔啱' };
  }

  /** 最新一點係咪夠新（防止停更數列扮最新）。age = 最新一點距 today 幾多日 */
  function checkFresh(points, maxAgeDays, today) {
    if (!points.length) return { ok: false, age: null, last: null, why: '冇數據' };
    var last = points[points.length - 1][0], age = dayDiff(last, today);
    if (maxAgeDays == null || age <= maxAgeDays) return { ok: true, age: age, last: last };
    return { ok: false, age: age, last: last, why: '最新一點係 ' + last + '（' + age + ' 日前），超過 ' + maxAgeDays + ' 日，數列可能已停更' };
  }

  /* ================= 組合快照 ================= */
  /**
   * parts: { generatedAt, label, sources:[{id,name,status,asOf,note}], markets:[{id,label,rows}],
   *          series:[{sym,...}], liquidity:{key:{zh,src,unit,points}} }
   */
  function buildSnapshot(parts) {
    return {
      schema: config.SCHEMA,
      meta: {
        mode: 'live',
        generatedAt: parts.generatedAt,
        label: parts.label || '真實數據',
        sources: parts.sources
      },
      cot: { markets: parts.markets || [] },
      prices: { series: parts.series || [] },
      liquidity: { series: parts.liquidity || {} }
    };
  }

  return {
    COT_DATASETS: COT_DATASETS, HOSTS: HOSTS,
    resolveCotFields: resolveCotFields, parseCotRows: parseCotRows, cotSanity: cotSanity, attachPrices: attachPrices,
    cotUrlByCodes: cotUrlByCodes, cotUrlByLike: cotUrlByLike, socrataUrl: socrataUrl,
    yahooUrl: yahooUrl, parseYahooChart: parseYahooChart, dropIncompleteUS: dropIncompleteUS,
    stooqUrl: stooqUrl, parseStooqCsv: parseStooqCsv,
    fredUrl: fredUrl, parseFredCsv: parseFredCsv,
    stablecoinUrl: stablecoinUrl, parseStablecoins: parseStablecoins,
    scalePoints: scalePoints, trimSince: trimSince, checkRange: checkRange, checkFresh: checkFresh,
    buildSnapshot: buildSnapshot,
    util: { num: num, isoDate: isoDate, dayDiff: dayDiff, addDays: addDays, unixToDate: unixToDate }
  };
});
