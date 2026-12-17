/*
 * 全球大戶資金流向 — 分析引擎（純函數，無 DOM，可喺 Node 測試）
 *
 * 輸入：data/snapshot（見 README「數據格式」）
 * 輸出：持倉名義金額、窗口資金流、按比例配對（Sankey）、價量指標、流動性、訊號。
 *
 * 重要概念（亦會喺介面「方法」頁解釋）：
 *  - 「資金流」= 大戶期貨「淨持倉」嘅變動 × 合約價值 × 當週價格。係名義持倉變動（exposure），唔係現金。
 *    計法係每週 Δ張數 × 價格，再加總，所以唔會將「價格升跌令名義值變大／變細」當成資金流。
 *  - 「A → B」配對係按比例推算（賣出方 × 買入方 ÷ 總額），唔係實測；實測嘅只有每個資產類別嘅淨變動。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./config.js'));
  else { root.MF = root.MF || {}; root.MF.engine = factory(root.MF.config); }
})(typeof self !== 'undefined' ? self : this, function (config) {
  'use strict';

  /* ================= 小工具 ================= */
  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function sum(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s; }
  function mean(a) { return a.length ? sum(a) / a.length : NaN; }
  function std(a) {
    if (a.length < 2) return NaN;
    var m = mean(a), s = 0;
    for (var i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m);
    return Math.sqrt(s / (a.length - 1));
  }
  function median(a) {
    if (!a.length) return NaN;
    var b = a.slice().sort(function (x, y) { return x - y; }), n = b.length;
    return n % 2 ? b[(n - 1) / 2] : (b[n / 2 - 1] + b[n / 2]) / 2;
  }
  /** 百分位排名（0–100）：低於 x 嘅比例 + 一半相等 */
  function percentileRank(arr, x) {
    var n = 0, lt = 0, eq = 0;
    for (var i = 0; i < arr.length; i++) {
      if (!isNum(arr[i])) continue;
      n++;
      if (arr[i] < x) lt++; else if (arr[i] === x) eq++;
    }
    return n ? (lt + eq / 2) / n * 100 : NaN;
  }
  function parseDate(s) { var p = String(s).slice(0, 10).split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
  function daysBetween(a, b) { return Math.round((parseDate(b) - parseDate(a)) / 86400000); }
  function addDays(s, n) { return new Date(parseDate(s) + n * 86400000).toISOString().slice(0, 10); }
  function byDate(a, b) { return a.d < b.d ? -1 : a.d > b.d ? 1 : 0; }

  /* ================= 格式化 ================= */
  function trimNum(x, d) {
    var s = x.toFixed(d);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  /**
   * 美元金額。mode 'B'：$12.3B；mode 'yi'：123億（o.unit 加「美元」）。
   * o.plus：正數顯示 +。負數用全形減號 −，方便同連字號分開。
   */
  function fmtUSD(v, mode, o) {
    if (!isNum(v)) return '—';
    o = o || {};
    var a = Math.abs(v), s;
    if (mode === 'yi') {
      var yi = a / 1e8;
      if (yi >= 1e4) s = trimNum(yi / 1e4, 2) + '萬億';
      else if (yi >= 100) s = Math.round(yi).toLocaleString('en-US') + '億';
      else if (yi >= 1) s = trimNum(yi, 1) + '億';
      else if (a >= 1e4) s = Math.round(a / 1e4).toLocaleString('en-US') + '萬';
      else s = '0';
      if (o.unit && s !== '0') s += '美元';
    } else {
      if (a >= 1e12) s = '$' + trimNum(a / 1e12, 2) + 'T';
      else if (a >= 1e11) s = '$' + Math.round(a / 1e9) + 'B';
      else if (a >= 1e9) s = '$' + trimNum(a / 1e9, 1) + 'B';
      else if (a >= 1e6) s = '$' + Math.round(a / 1e6) + 'M';
      else if (a >= 1e3) s = '$' + Math.round(a / 1e3) + 'K';
      else s = '$' + Math.round(a);
    }
    if (s === '0' || s === '$0') return s;
    return (v < 0 ? '−' : (o.plus ? '+' : '')) + s;
  }
  function fmtPct(x, d, plus) {
    if (!isNum(x)) return '—';
    var s = (Math.abs(x) * 100).toFixed(d == null ? 1 : d);
    return (x < 0 ? '−' : (plus ? '+' : '')) + s + '%';
  }

  /* ================= COT：單一市場 ================= */
  /**
   * 轉倉週（見 config.js ROLL 嘅說明）：季度月份，未平倉量（OI）比上一週升 ≥ ROLL.jump。
   * 新舊合約重疊嗰週，大戶淨倉會失真，下一週舊合約到期、OI 回落，淨倉變動常常回吐一部分。
   * 美股指數期貨（cfg.roll）同日到期，所以只要其中一隻 OI 急升，呢週四隻都當轉倉週。
   * 轉倉週嘅報告唔採用：淨倉變動歸入下一份採用嘅報告（兩週合計）；最新一週係轉倉週就暫時唔計。
   */
  function oiJump(prev, r) {
    if (!prev || !isNum(prev.oi) || !isNum(r.oi) || !(prev.oi > 0)) return null;
    return r.oi / prev.oi - 1;
  }
  function isRollWeek(prev, r) {
    var j = oiJump(prev, r);
    return (j != null && j >= config.ROLL.jump && config.ROLL.months.indexOf(+String(r.d).slice(5, 7)) >= 0) ? j : null;
  }
  /** items: [{cfg, rows（已排序）}] → { 日期: { jump: 最大升幅, top: 升幅最大嘅市場, by: [觸發嘅市場] } } */
  function findRollDates(items) {
    var out = {};
    items.forEach(function (it) {
      if (!it.cfg.roll) return;
      for (var i = 1; i < it.rows.length; i++) {
        var j = isRollWeek(it.rows[i - 1], it.rows[i]);
        if (j == null) continue;
        var o = out[it.rows[i].d] || (out[it.rows[i].d] = { jump: j, top: it.cfg.id, by: [] });
        o.by.push(it.cfg.id);
        if (j > o.jump) { o.jump = j; o.top = it.cfg.id; }
      }
    });
    return out;
  }
  function sortedRows(raw) {
    // 複製每一行：引擎唔可以改動呼叫者傳入嘅 snapshot
    return (raw.rows || []).filter(function (r) { return r && r.d; })
      .map(function (r) { return Object.assign({}, r); }).sort(byDate);
  }

  /** opts.roll === false：保留轉倉週原始報告；opts.rollDates：跨市場共用嘅轉倉週日期（冇就用自己嘅 OI） */
  function prepareMarket(raw, cfg, opts) {
    opts = opts || {};
    var rows = sortedRows(raw);
    var lastPx = null, lastPxD = null, filled = 0, missing = 0, i, r;
    for (i = 0; i < rows.length; i++) {
      r = rows[i];
      if (isNum(r.px) && r.px > 0) { r._px = r.px; lastPx = r.px; lastPxD = r.d; }
      else if (lastPx != null && daysBetween(lastPxD, r.d) <= 14) { r._px = lastPx; filled++; }
      else { r._px = null; missing++; }
    }
    // 轉倉週：剔走
    var rollDropped = [], rollPending = null;
    if (cfg.roll && opts.roll !== false) {
      var rd = opts.rollDates || findRollDates([{ cfg: cfg, rows: rows }]), kept = [];
      for (i = 0; i < rows.length; i++) {
        if (rd[rows[i].d] && i > 0) rollDropped.push({ d: rows[i].d, jump: oiJump(rows[i - 1], rows[i]) });
        else kept.push(rows[i]);
      }
      rows = kept;
      var lastKept = rows.length ? rows[rows.length - 1].d : null;
      var tail = rollDropped.filter(function (x) { return lastKept == null || x.d > lastKept; });
      if (tail.length) rollPending = { id: cfg.id, zh: cfg.zh, d: tail[tail.length - 1].d, jump: tail[tail.length - 1].jump, usedDate: lastKept };
    }
    var lastUnit = null;
    for (i = rows.length - 1; i >= 0; i--) {
      if (rows[i]._px != null) { lastUnit = rows[i]._px * cfg.vpp; break; }
    }
    var issues = [];
    var scaleOk = lastUnit != null && lastUnit >= cfg.unit[0] && lastUnit <= cfg.unit[1];
    if (lastUnit == null) issues.push('冇價格，無法換算名義金額');
    else if (!scaleOk) issues.push('單張合約價值 ' + Math.round(lastUnit).toLocaleString('en-US') +
      ' 美元，超出合理範圍，價格單位可能有誤，已排除');
    if (filled > 0) issues.push(filled + ' 週用咗前一個價格補位');
    if (missing > 0) issues.push(missing + ' 週冇價格');
    if (rollDropped.length) {
      issues.push(rollDropped.length + ' 個季度轉倉週報告唔採用（新舊合約重疊，未平倉量單週升 ≥ ' + Math.round(config.ROLL.jump * 100) +
        '%，淨倉會失真）' + (rollPending ? '；最新一週 ' + rollPending.d + ' 係轉倉週，暫時唔計，以 ' + rollPending.usedDate + ' 為準' : ''));
    }
    return { id: cfg.id, cfg: cfg, rows: rows, scaleOk: scaleOk, lastUnit: lastUnit,
             filled: filled, missing: missing, issues: issues, label: raw.label || null,
             rollDropped: rollDropped, rollPending: rollPending };
  }

  function buildGroupSeries(mk, g) {
    var out = [], prev = null;
    for (var i = 0; i < mk.rows.length; i++) {
      var r = mk.rows[i], p = r[g];
      if (!p || !isNum(p[0]) || !isNum(p[1])) continue;
      var net = p[0] - p[1];
      var o = {
        d: r.d, long: p[0], short: p[1], net: net, oi: r.oi, px: r._px,
        netPct: r.oi > 0 ? net / r.oi : null,
        notional: r._px != null ? net * mk.cfg.vpp * r._px : null,
        flow: null
      };
      if (prev && r._px != null) o.flow = (net - prev.net) * mk.cfg.vpp * r._px;
      out.push(o);
      prev = o;
    }
    return out;
  }

  /** 最近 k 週嘅資金流（每週 Δ淨張數 × 合約價值 × 當週價格 加總） */
  function windowFlow(series, k) {
    var n = series.length;
    if (n < 2) return null;
    var from = Math.max(1, n - k), s = 0, cnt = 0, miss = 0;
    for (var i = from; i < n; i++) {
      var f = series[i].flow;
      if (f == null) miss++; else { s += f; cnt++; }
    }
    // from：窗口起點（第一個變動之前嗰份報告），to：最後一份報告 — 轉倉週被剔走時，兩者之間可以多過 k 週
    return { flow: s, weeks: cnt, missing: miss, asked: k, from: series[from - 1].d, to: series[n - 1].d };
  }

  function rollingZ(weekly, k) {
    var f = weekly.flows, n = f.length;
    if (n < k + 40) return null;
    var roll = [], s = 0, i;
    for (i = 0; i < n; i++) {
      s += f[i];
      if (i >= k) s -= f[i - k];
      if (i >= k - 1) roll.push(s);
    }
    var cur = roll[roll.length - 1], hist = roll.slice(0, -1), sd = std(hist);
    if (!(sd > 0)) return null;
    return { z: (cur - mean(hist)) / sd, cur: cur, mean: mean(hist), sd: sd, n: hist.length };
  }

  /* ================= 按比例配對（Sankey） ================= */
  /**
   * flows: [{bucket, flow}]；o.exclude: 唔納入配對嘅 bucket。
   * 賣出方 = 淨減持，買入方 = 淨增持。兩邊總額唔等：
   *   買入 > 賣出 → 加一個「新增資金」賣出方補差；賣出 > 買入 → 加一個「離場」買入方。
   * 配對 link(s,t) = s × t ÷ 總額，所以每個節點嘅流出／流入加起上嚟等於佢嘅實測淨額。
   */
  function allocate(flows, o) {
    o = o || {};
    var ex = {};
    (o.exclude || []).forEach(function (b) { ex[b] = 1; });
    var sellers = [], buyers = [];
    flows.forEach(function (f) {
      if (ex[f.bucket] || !isNum(f.flow) || f.flow === 0) return;
      if (f.flow < 0) sellers.push({ id: f.bucket, value: -f.flow });
      else buyers.push({ id: f.bucket, value: f.flow });
    });
    var O = sum(sellers.map(function (x) { return x.value; }));
    var I = sum(buyers.map(function (x) { return x.value; }));
    var total = Math.max(O, I), eps = total * 1e-9;
    var by = function (a, b) { return b.value - a.value; };
    sellers.sort(by); buyers.sort(by);
    if (I > O + eps) sellers.push({ id: '__new', value: I - O, pseudo: true });
    else if (O > I + eps) buyers.push({ id: '__exit', value: O - I, pseudo: true });
    var links = [];
    if (total > 0) {
      sellers.forEach(function (s) {
        buyers.forEach(function (t) {
          var v = s.value * t.value / total;
          if (v > 0) links.push({ from: s.id, to: t.id, value: v });
        });
      });
    }
    return { sellers: sellers, buyers: buyers, links: links, total: total, out: O, inn: I };
  }

  /* ================= 價量指標（ETF） ================= */
  function assetStat(series, meta) {
    var c = series.c || [], t = series.t || [], v = series.v || [], h = series.h || [], l = series.l || [];
    var a = (series.adj && series.adj.length === c.length) ? series.adj : c;
    var n = c.length;
    if (n < 30) return { sym: meta.sym, zh: meta.zh, cls: meta.cls, ok: false, reason: '數據不足（' + n + ' 日）' };
    var last = n - 1;
    function ret(days) {
      var j = last - days;
      if (j < 0 || !isNum(a[j]) || !isNum(a[last]) || a[j] === 0) return null;
      return a[last] / a[j] - 1;
    }
    // YTD：上年最後一個交易日做基準
    var year = t[last].slice(0, 4), j = -1;
    for (var i = last; i >= 0; i--) { if (t[i].slice(0, 4) < year) { j = i; break; } }
    var ytd = (j >= 0 && a[j]) ? a[last] / a[j] - 1 : null;
    // 成交額（美元）
    var dv = [];
    for (i = 0; i < n; i++) dv.push(isNum(c[i]) && isNum(v[i]) ? c[i] * v[i] : null);
    function avgDv(from, to) {
      var s = 0, k = 0;
      for (var q = Math.max(0, from); q <= to; q++) if (dv[q] != null) { s += dv[q]; k++; }
      return k ? s / k : null;
    }
    var avg5 = avgDv(last - 4, last), avg60 = avgDv(last - 59, last), avg20 = avgDv(last - 19, last);
    var ratio = (avg5 != null && avg60) ? avg5 / avg60 : null;
    // Chaikin Money Flow (20)
    var mfv = 0, vs = 0;
    for (i = Math.max(0, last - 19); i <= last; i++) {
      if (!isNum(h[i]) || !isNum(l[i]) || !isNum(c[i]) || !isNum(v[i])) continue;
      var rng = h[i] - l[i];
      if (rng > 0) mfv += ((c[i] - l[i]) - (h[i] - c[i])) / rng * v[i];
      vs += v[i];
    }
    var cmf = vs > 0 ? mfv / vs : null;
    // 5 日報酬嘅歷史波幅（約 1 年），用嚟標準化「呢個星期升跌幾大」
    var w5 = [];
    for (i = last; i - 5 >= 0 && w5.length < 50; i -= 5) {
      if (a[i - 5]) w5.push(a[i] / a[i - 5] - 1);
    }
    var sig5 = std(w5);
    var w1 = ret(5);
    // 200 日平均
    var ma200 = null;
    if (n >= 200) { var s2 = 0; for (i = last - 199; i <= last; i++) s2 += c[i]; ma200 = s2 / 200; }
    var hi = -Infinity;
    for (i = Math.max(0, last - 251); i <= last; i++) if (isNum(c[i]) && c[i] > hi) hi = c[i];
    // 60 日走勢（指數化 = 100）
    var base = a[Math.max(0, last - 59)], spark = [];
    for (i = Math.max(0, last - 59); i <= last; i++) spark.push(base ? a[i] / base * 100 : null);
    return {
      sym: meta.sym, zh: meta.zh, cls: meta.cls, ok: true,
      last: c[last], lastDate: t[last],
      ret: { w1: w1, m1: ret(21), m3: ret(63), m6: ret(126), ytd: ytd },
      w1z: (isNum(w1) && sig5 > 0) ? w1 / sig5 : null,
      dv20: avg20, dv5: avg5, dv60: avg60, turnRatio: ratio,
      cmf: cmf,
      vs200: ma200 ? c[last] / ma200 - 1 : null,
      dd52: hi > 0 ? c[last] / hi - 1 : null,
      spark: spark
    };
  }

  /* ================= 流動性 ================= */
  function pointsAtOrBefore(points, date) {
    var lo = 0, hi = points.length - 1, ans = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (points[mid][0] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }
  function liqStat(points, o) {
    o = o || {};
    if (!points || points.length < 8) return null;
    var n = points.length, lastP = points[n - 1], last = lastP[1], d = lastP[0];
    // 比較點同目標日期相隔太遠（例如季度數列計 4 週變動）就唔計，免得將 13 週變動當做 4 週
    function tol(days) { return Math.max(10, days * 0.5); }
    function chg(days) {
      var target = addDays(d, -days), idx = pointsAtOrBefore(points, target);
      if (idx < 0 || idx === n - 1 || daysBetween(points[idx][0], target) > tol(days)) return null;
      return last - points[idx][1];
    }
    // 歷史上同樣長度嘅變動分佈 → z 分數
    function chgZ(days) {
      var ch = [];
      for (var i = n - 2; i >= 0; i--) {
        var di = points[i][0], tgt = addDays(di, -days), j = pointsAtOrBefore(points, tgt);
        if (j < 0) break;
        if (daysBetween(points[j][0], tgt) > tol(days)) continue;
        ch.push(points[i][1] - points[j][1]);
        if (ch.length >= 260) break;
      }
      var cur = chg(days);
      if (cur == null || ch.length < 30) return null;
      var sd = std(ch);
      return sd > 0 ? (cur - mean(ch)) / sd : null;
    }
    var vals5y = points.filter(function (p) { return daysBetween(p[0], d) <= 365 * 5; }).map(function (p) { return p[1]; });
    return {
      last: last, date: d,
      d4w: chg(28), d13w: chg(91), z4w: chgZ(28),
      pct5y: percentileRank(vals5y, last),
      max5y: Math.max.apply(null, vals5y),
      spark: points.slice(-52).map(function (p) { return p[1]; })
    };
  }

  /* ================= 主介面 ================= */
  /** opts.roll === false：保留轉倉週嘅原始報告（預設剔走，見 isRollWeek） */
  function prepare(snap, opts) {
    opts = opts || {};
    var model = { snap: snap, markets: {}, cache: {}, notes: [], rollAdjusted: opts.roll !== false };
    var known = [];
    ((snap.cot && snap.cot.markets) || []).forEach(function (raw) {
      var cfg = config.marketById[raw.id];
      if (!cfg) { model.notes.push('未知 CFTC 市場 ' + raw.id + '，已略過'); return; }
      known.push({ raw: raw, cfg: cfg });
    });
    model.rollDates = findRollDates(known.map(function (k) { return { cfg: k.cfg, rows: sortedRows(k.raw) }; }));
    known.forEach(function (k) {
      model.markets[k.raw.id] = prepareMarket(k.raw, k.cfg, { roll: opts.roll, rollDates: model.rollDates });
    });
    var latest = '';
    Object.keys(model.markets).forEach(function (id) {
      var rows = model.markets[id].rows;
      if (rows.length && rows[rows.length - 1].d > latest) latest = rows[rows.length - 1].d;
    });
    model.latestCot = latest || null;
    // 最新一週係轉倉週、暫時唔計嘅市場
    model.rollNotes = [];
    config.MARKETS.forEach(function (cfg) {
      var mk = model.markets[cfg.id];
      if (mk && mk.rollPending) model.rollNotes.push({ id: cfg.id, zh: cfg.zh, bucket: cfg.bucket,
        d: mk.rollPending.d, jump: mk.rollPending.jump, usedDate: mk.rollPending.usedDate });
    });

    function series(id, g) {
      var key = id + '|' + g;
      if (!model.cache[key]) model.cache[key] = model.markets[id] ? buildGroupSeries(model.markets[id], g) : [];
      return model.cache[key];
    }

    /** 呢個市場係咪可以用嚟計資金流（有數據、單位正常、唔過期） */
    function eligible(id, g) {
      var mk = model.markets[id], ser = series(id, g);
      if (!mk) return { ok: false, why: '冇數據' };
      if (!ser.length) return { ok: false, why: '呢個類別冇持倉數據' };
      if (!mk.scaleOk) return { ok: false, why: mk.lastUnit == null ? '冇價格' : '價格單位可疑' };
      if (model.latestCot && daysBetween(ser[ser.length - 1].d, model.latestCot) > 21) return { ok: false, why: '數據過期' };
      return { ok: true };
    }

    function bucketWeekly(g, bucket) {
      var key = 'bw|' + g + '|' + bucket;
      if (model.cache[key]) return model.cache[key];
      var map = {};
      Object.keys(model.markets).forEach(function (id) {
        if (model.markets[id].cfg.bucket !== bucket || !eligible(id, g).ok) return;
        series(id, g).forEach(function (r) { if (r.flow != null) map[r.d] = (map[r.d] || 0) + r.flow; });
      });
      var dates = Object.keys(map).sort();
      return (model.cache[key] = { dates: dates, flows: dates.map(function (d) { return map[d]; }) });
    }

    function bucketFlows(g, k) {
      var res = config.BUCKET_ORDER.map(function (b) {
        return { bucket: b, flow: 0, markets: [], skipped: [], weeks: 0 };
      });
      var byB = {};
      res.forEach(function (r) { byB[r.bucket] = r; });
      config.MARKETS.forEach(function (cfg) {
        var rec = byB[cfg.bucket];
        if (!model.markets[cfg.id]) { rec.skipped.push({ id: cfg.id, zh: cfg.zh, why: '冇數據' }); return; }
        var el = eligible(cfg.id, g);
        if (!el.ok) { rec.skipped.push({ id: cfg.id, zh: cfg.zh, why: el.why }); return; }
        var wf = windowFlow(series(cfg.id, g), k);
        if (!wf) { rec.skipped.push({ id: cfg.id, zh: cfg.zh, why: '數據不足' }); return; }
        rec.flow += wf.flow;
        rec.weeks = Math.max(rec.weeks, wf.weeks);
        rec.markets.push({ id: cfg.id, zh: cfg.zh, flow: wf.flow, weeks: wf.weeks, missing: wf.missing,
                           from: wf.from, to: wf.to, roll: model.markets[cfg.id].rollPending || null });
      });
      res.forEach(function (r) {
        r.z = r.markets.length ? rollingZ(bucketWeekly(g, r.bucket), k) : null;
        r.covered = r.markets.length > 0;
      });
      return res;
    }

    function marketRows(g, k) {
      return config.MARKETS.map(function (cfg) {
        var base = { id: cfg.id, zh: cfg.zh, bucket: cfg.bucket, caution: cfg.caution, signal: cfg.signal };
        var mk = model.markets[cfg.id];
        if (!mk) return Object.assign(base, { ok: false, why: '冇數據' });
        var ser = series(cfg.id, g), el = eligible(cfg.id, g);
        if (!ser.length) return Object.assign(base, { ok: false, why: el.why });
        var n = ser.length, L = ser[n - 1];
        var hist = ser.slice(-156).map(function (r) { return r.netPct; }).filter(isNum);
        var prev4 = n > 4 ? ser[n - 5] : null;
        var flip = false;
        if (prev4 && isNum(prev4.netPct) && isNum(L.netPct) &&
            Math.abs(prev4.netPct) >= 0.005 && Math.abs(L.netPct) >= 0.005 &&
            (prev4.netPct > 0) !== (L.netPct > 0)) flip = true;
        var w = function (kk) { var x = el.ok ? windowFlow(ser, kk) : null; return x ? x.flow : null; };
        return Object.assign(base, {
          ok: true, usable: el.ok, why: el.ok ? null : el.why,
          date: L.d, net: L.net, long: L.long, short: L.short, oi: L.oi, px: L.px,
          netPct: L.netPct, notional: el.ok ? L.notional : null,
          pct: hist.length >= 52 ? percentileRank(hist, L.netPct) : null,
          flow1: w(1), flow4: w(4), flow13: w(13), flow26: w(26), flowK: w(k),
          flip: flip, prevNet: prev4 ? prev4.net : null,
          spark: ser.slice(-52).map(function (r) { return r.netPct; }),
          rollPending: mk.rollPending || null, rollWeeks: mk.rollDropped.length
        });
      });
    }

    function assetStats() {
      if (model.cache.assets) return model.cache.assets;
      var out = [], bySym = {};
      ((snap.prices && snap.prices.series) || []).forEach(function (s) { bySym[s.sym] = s; });
      config.ASSETS.forEach(function (meta) {
        var s = bySym[meta.sym];
        out.push(s ? assetStat(s, meta) : { sym: meta.sym, zh: meta.zh, cls: meta.cls, ok: false, reason: '冇數據' });
      });
      return (model.cache.assets = out);
    }

    function liquidity() {
      if (model.cache.liq) return model.cache.liq;
      var raw = (snap.liquidity && snap.liquidity.series) || {}, res = {}, key;
      for (key in raw) {
        if (raw[key] && raw[key].points && raw[key].points.length) res[key] = { zh: raw[key].zh, src: raw[key].src, points: raw[key].points };
      }
      // 派生：淨流動性 = 聯儲局資產 − TGA − RRP
      if (res.fed_assets && res.tga && res.rrp) {
        var tg = res.tga.points, rr = res.rrp.points, pts2 = [];
        res.fed_assets.points.forEach(function (p) {
          var it = pointsAtOrBefore(tg, p[0]), ir = pointsAtOrBefore(rr, p[0]);
          if (it < 0 || ir < 0) return;
          if (daysBetween(tg[it][0], p[0]) > 7 || daysBetween(rr[ir][0], p[0]) > 7) return;
          pts2.push([p[0], p[1] - tg[it][1] - rr[ir][1]]);
        });
        if (pts2.length >= 8) res.net_liq = { zh: '淨流動性（聯儲局資產 − TGA − RRP）', src: '推算', points: pts2, derived: true };
      }
      Object.keys(res).forEach(function (k) { res[k].stat = liqStat(res[k].points); });
      return (model.cache.liq = res);
    }

    return {
      snap: snap, model: model, latestCot: model.latestCot, rollNotes: model.rollNotes, rollDates: model.rollDates,
      series: series, eligible: eligible,
      bucketWeekly: bucketWeekly, bucketFlows: bucketFlows, marketRows: marketRows,
      assetStats: assetStats, liquidity: liquidity,
      allocate: allocate
    };
  }

  return {
    prepare: prepare, allocate: allocate, windowFlow: windowFlow, rollingZ: rollingZ,
    assetStat: assetStat, liqStat: liqStat, buildGroupSeries: buildGroupSeries, prepareMarket: prepareMarket, isRollWeek: isRollWeek, findRollDates: findRollDates,
    percentileRank: percentileRank, mean: mean, std: std, median: median,
    parseDate: parseDate, daysBetween: daysBetween, addDays: addDays,
    fmtUSD: fmtUSD, fmtPct: fmtPct, isNum: isNum
  };
});
