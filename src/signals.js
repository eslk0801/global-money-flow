/*
 * 全球大戶資金流向 — 訊號規則同數據健康檢查
 *
 * 每個訊號都係「規則 + 數字證據」，唔係預測。每條規則嘅門檻寫死喺呢度，方便你檢視同修改。
 * 訊號只描述「大戶持倉／價量發生咗咩事」，唔會叫你買或賣。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./config.js'), require('./engine.js'));
  else { root.MF = root.MF || {}; root.MF.signals = factory(root.MF.config, root.MF.engine); }
})(typeof self !== 'undefined' ? self : this, function (config, E) {
  'use strict';

  var KINDS = {
    rotation:   '資金轉向',
    move:       '大額增減持',
    crowd:      '持倉擠迫',
    flip:       '多空轉換',
    divergence: '價格背離',
    activity:   '價量異動',
    liquidity:  '場外資金'
  };

  function sgnWord(x) { return x >= 0 ? '增持' : '減持'; }
  function fx(z) { return (z >= 0 ? '+' : '−') + Math.abs(z).toFixed(1) + 'σ'; }

  function build(ctx, o) {
    o = o || {};
    var g = o.group || 'lev', k = o.weeks || 4;
    var gname = config.GROUPS[g].short;
    var fmt = o.fmt || function (v, plus) { return E.fmtUSD(v, 'B', { plus: plus }); };
    var out = [];
    function add(s) { s.score = s.score || 0; out.push(s); }

    /* ---- 1. 資金轉向 + 2. 單一資產類別大額增減持 ---- */
    var bf = ctx.bucketFlows(g, k).filter(function (b) {
      return b.covered && (o.includeRates || b.bucket !== 'us_rates');
    });
    var al = ctx.allocate(bf.map(function (b) { return { bucket: b.bucket, flow: b.flow }; }));
    var sellers = bf.filter(function (b) { return b.flow < 0; }).sort(function (a, b) { return a.flow - b.flow; });
    var buyers = bf.filter(function (b) { return b.flow > 0; }).sort(function (a, b) { return b.flow - a.flow; });
    var topS = sellers[0], topB = buyers[0], used = {};
    if (topS && topB) {
      var zs = topS.z ? -topS.z.z : null, zb = topB.z ? topB.z.z : null;
      var strength = (zs != null && zb != null) ? Math.min(zs, zb) : null;
      var sev = strength == null ? 1 : strength >= 2 ? 3 : strength >= 1.25 ? 2 : strength >= 0.75 ? 1 : 0;
      if (sev > 0) {
        var link = al.links.filter(function (l) { return l.from === topS.bucket && l.to === topB.bucket; })[0];
        var nm = function (b) { return config.BUCKETS[b.bucket].zh; };
        used[topS.bucket] = used[topB.bucket] = true;
        add({
          id: 'rot-' + topS.bucket + '-' + topB.bucket, kind: 'rotation', sev: sev, dir: 'flow',
          score: strength == null ? 0.5 : strength,
          title: nm(topS) + ' → ' + nm(topB) + '：' + gname + '轉倉',
          detail: '過去 ' + k + ' 週，' + gname + '淨減持' + nm(topS) + '約 ' + fmt(-topS.flow) +
            '，淨增持' + nm(topB) + '約 ' + fmt(topB.flow) + '（期貨名義持倉，唔係現金）。' +
            (link ? '按比例推算，約 ' + fmt(link.value) + ' 由前者轉向後者。' : ''),
          caveat: '「轉向」配對係按比例推算；實測嘅只有兩邊各自嘅淨變動。',
          evidence: [
            { k: nm(topS) + ' 淨變動', v: fmt(topS.flow, true) + (zs != null ? '（' + fx(-zs) + '）' : '') },
            { k: nm(topB) + ' 淨變動', v: fmt(topB.flow, true) + (zb != null ? '（' + fx(zb) + '）' : '') }
          ],
          refs: { buckets: [topS.bucket, topB.bucket] }
        });
      }
    }
    bf.forEach(function (b) {
      if (used[b.bucket] || !b.z || Math.abs(b.z.z) < 2) return;
      var nmz = config.BUCKETS[b.bucket].zh, up = b.flow > 0;
      add({
        id: 'move-' + b.bucket, kind: 'move', sev: Math.abs(b.z.z) >= 3 ? 3 : 2, dir: up ? 'in' : 'out',
        score: Math.abs(b.z.z),
        title: nmz + '：' + gname + '大幅' + sgnWord(b.flow),
        detail: '過去 ' + k + ' 週淨' + sgnWord(b.flow) + nmz + '約 ' + fmt(Math.abs(b.flow)) +
          '，喺過去 ' + b.z.n + ' 個同樣長度嘅窗口入面屬極端（' + fx(b.z.z) + '）。',
        caveat: '期貨持倉變動包含對沖同套利，唔一定係方向性睇法。',
        evidence: [{ k: '淨變動', v: fmt(b.flow, true) }, { k: '相對歷史', v: fx(b.z.z) }],
        refs: { buckets: [b.bucket] }
      });
    });

    /* ---- 3. 擠迫 + 4. 多空轉換 ---- */
    var rows = ctx.marketRows(g, k);
    rows.forEach(function (r) {
      if (!r.ok || !r.usable || !r.signal) return;
      if (r.pct != null && (r.pct >= 90 || r.pct <= 10)) {
        // 百分位只係「同過去 3 年比較」。淨持倉符號同極端方向一致先叫「擠迫」，否則係空頭回補／多頭減持。
        var hi = r.pct >= 90, extreme = r.pct >= 95 || r.pct <= 5, crowded = hi ? r.net > 0 : r.net < 0;
        var ttl, why;
        if (crowded) {
          ttl = gname + (hi ? '偏多擠迫' : '偏空擠迫');
          why = '持倉愈擠迫，一旦行情逆轉，平倉盤愈易放大波動；但擠迫可以維持好耐，本身唔係反轉訊號。';
        } else if (hi) {
          ttl = gname + '空倉回補至近 3 年最少';
          why = '淨持倉仍然係淨空，但比近 3 年大部分時間都細，代表空頭已大幅回補。';
        } else {
          ttl = gname + '多倉降至近 3 年低位';
          why = '淨持倉仍然係淨多，但比近 3 年大部分時間都細，代表多頭已大幅減持。';
        }
        add({
          id: 'crowd-' + r.id, kind: 'crowd', sev: (crowded && extreme) ? 2 : 1, dir: hi ? 'in' : 'out',
          score: Math.abs(r.pct - 50) / 10 * (crowded ? 1 : 0.6),
          title: r.zh + '：' + ttl,
          detail: '淨持倉佔未平倉合約 ' + E.fmtPct(r.netPct, 1) + '，處於近 3 年嘅第 ' + Math.round(r.pct) + ' 百分位。' + why,
          caveat: null,
          evidence: [{ k: '淨持倉／未平倉', v: E.fmtPct(r.netPct, 1) }, { k: '3 年百分位', v: Math.round(r.pct) + '' }],
          refs: { markets: [r.id], buckets: [r.bucket] }
        });
      }
      if (r.flip) {
        var nowLong = r.net > 0;
        add({
          id: 'flip-' + r.id, kind: 'flip', sev: 2, dir: nowLong ? 'in' : 'out', score: 2,
          title: r.zh + '：' + gname + '由淨' + (nowLong ? '空轉多' : '多轉空'),
          detail: '4 週前淨持倉 ' + Math.round(r.prevNet).toLocaleString('en-US') + ' 張，最新 ' +
            Math.round(r.net).toLocaleString('en-US') + ' 張（佔未平倉 ' + E.fmtPct(r.netPct, 1) + '）。',
          caveat: '轉換亦可能只係短期調倉；睇多幾週先確認。',
          evidence: [{ k: '4 週前', v: Math.round(r.prevNet).toLocaleString('en-US') + ' 張' }, { k: '最新', v: Math.round(r.net).toLocaleString('en-US') + ' 張' }],
          refs: { markets: [r.id], buckets: [r.bucket] }
        });
      }
    });

    /* ---- 5. 價格與持倉背離 ---- */
    var kk = Math.max(4, k);
    config.MARKETS.forEach(function (cfg) {
      if (!cfg.signal || !ctx.eligible(cfg.id, g).ok) return;
      var ser = ctx.series(cfg.id, g), n = ser.length;
      if (n < kk + 60) return;
      var rp = [], dn = [], i;
      for (i = kk; i < n; i++) {
        var a = ser[i], b = ser[i - kk];
        if (a.px != null && b.px != null && b.px > 0 && isFinite(a.netPct) && a.netPct != null && b.netPct != null) {
          rp.push(a.px / b.px - 1);
          dn.push(a.netPct - b.netPct);
        }
      }
      if (rp.length < 52) return;
      var curP = rp[rp.length - 1], curN = dn[dn.length - 1];
      var hp = rp.slice(0, -1), hn = dn.slice(0, -1);
      var sp = E.std(hp), sn = E.std(hn);
      if (!(sp > 0) || !(sn > 0)) return;
      var zP = (curP - E.mean(hp)) / sp, zN = (curN - E.mean(hn)) / sn;
      if (Math.abs(zP) < 1 || Math.abs(zN) < 1 || (zP > 0) === (zN > 0)) return;
      var bear = zP > 0;
      var pp = (curN * 100).toFixed(1);
      add({
        id: 'div-' + cfg.id, kind: 'divergence', sev: Math.min(Math.abs(zP), Math.abs(zN)) >= 2 ? 2 : 1,
        dir: bear ? 'out' : 'in', score: Math.min(Math.abs(zP), Math.abs(zN)),
        title: cfg.zh + (bear ? '：價格升但' + gname + '減倉' : '：價格跌但' + gname + '增倉'),
        detail: '近 ' + kk + ' 週價格 ' + E.fmtPct(curP, 1, true) + '，但' + gname + '淨持倉佔未平倉合約變動 ' +
          (curN >= 0 ? '+' : '−') + Math.abs(pp) + ' 個百分點。' +
          (bear ? '升勢欠缺大戶增持支持，亦可能只係獲利回吐。' : '下跌期間大戶反而增持，有逆市吸納跡象，但亦可能入市過早。'),
        caveat: '背離只表示兩者方向唔一致，唔代表之後一定反轉。',
        evidence: [{ k: '價格變動', v: E.fmtPct(curP, 1, true) + '（' + fx(zP) + '）' },
                   { k: '持倉變動', v: (curN >= 0 ? '+' : '−') + Math.abs(pp) + 'pp（' + fx(zN) + '）' }],
        refs: { markets: [cfg.id], buckets: [cfg.bucket] }
      });
    });

    /* ---- 6. 價量異動（ETF） ---- */
    var act = [];
    ctx.assetStats().forEach(function (a) {
      if (!a.ok || (config.assetBySym[a.sym] && config.assetBySym[a.sym].quiet)) return;
      if (a.turnRatio != null && a.w1z != null && a.turnRatio >= 1.5 && Math.abs(a.w1z) >= 1.25) {
        var up = a.ret.w1 > 0;
        act.push({
          id: 'vol-' + a.sym, kind: 'activity', sev: (a.turnRatio >= 2 && Math.abs(a.w1z) >= 2) ? 2 : 1,
          dir: up ? 'in' : 'out', score: a.turnRatio * Math.abs(a.w1z) / 2,
          title: a.zh + '：放量' + (up ? '上升' : '下跌'),
          detail: '最近 5 日成交額係過去 60 日平均嘅 ' + a.turnRatio.toFixed(1) + ' 倍，1 週升跌 ' +
            E.fmtPct(a.ret.w1, 1, true) + '（約 ' + fx(a.w1z) + '）。',
          caveat: '成交額係真實量度，但無法分辨買方定賣方主動。',
          evidence: [{ k: '成交額 / 60日均', v: a.turnRatio.toFixed(2) + '×' }, { k: '1 週', v: E.fmtPct(a.ret.w1, 1, true) }],
          refs: { assets: [a.sym] }
        });
      } else if (a.cmf != null && Math.abs(a.cmf) >= 0.2) {
        var pos = a.cmf > 0;
        act.push({
          id: 'cmf-' + a.sym, kind: 'activity', sev: 1, dir: pos ? 'in' : 'out', score: Math.abs(a.cmf) * 4,
          title: a.zh + '：價量資金壓力' + (pos ? '偏強' : '偏弱'),
          detail: 'Chaikin 資金流（20 日）為 ' + (a.cmf >= 0 ? '+' : '−') + Math.abs(a.cmf).toFixed(2) +
            '：收市價多數' + (pos ? '靠近全日高位' : '靠近全日低位') + '，成交量配合。',
          caveat: '屬價量估算，唔係真實申購／贖回數據。',
          evidence: [{ k: 'CMF(20)', v: (a.cmf >= 0 ? '+' : '−') + Math.abs(a.cmf).toFixed(2) }],
          refs: { assets: [a.sym] }
        });
      }
    });
    act.sort(function (a, b) { return b.score - a.score; }).slice(0, 5).forEach(add);

    /* ---- 7. 場外資金／流動性 ---- */
    var liq = ctx.liquidity();
    var B = 1e9;
    if (liq.mmf_retail && liq.mmf_retail.stat && liq.mmf_retail.stat.pct5y >= 90) {
      var s1 = liq.mmf_retail.stat;
      add({
        id: 'liq-mmf', kind: 'liquidity', sev: s1.pct5y >= 97 ? 2 : 1, dir: 'neutral', score: s1.pct5y / 50,
        title: '場外資金：零售貨幣基金規模處於近 5 年高位',
        detail: '零售貨幣基金約 ' + fmt(s1.last * B) + '（' + s1.date + '），高於近 5 年 ' + Math.round(s1.pct5y) + '% 嘅時間；13 週變動 ' +
          (s1.d13w != null ? fmt(s1.d13w * B, true) : '—') + '。場外資金多代表有潛在入市資金，但亦反映高息環境下嘅避險需求。',
        caveat: '規模大唔等於會入市；要睇資金有冇開始流出貨幣基金。',
        evidence: [{ k: '規模', v: fmt(s1.last * B) }, { k: '5 年百分位', v: Math.round(s1.pct5y) + '' }],
        refs: {}
      });
    }
    ['net_liq', 'stable'].forEach(function (key) {
      var L = liq[key];
      if (!L || !L.stat || L.stat.z4w == null || Math.abs(L.stat.z4w) < 1.25 || L.stat.d4w == null) return;
      var up = L.stat.d4w > 0;
      add({
        id: 'liq-' + key, kind: 'liquidity', sev: Math.abs(L.stat.z4w) >= 2 ? 2 : 1, dir: up ? 'in' : 'out',
        score: Math.abs(L.stat.z4w),
        title: key === 'net_liq' ? '淨流動性' + (up ? '明顯增加' : '明顯減少') : '穩定幣供應' + (up ? '快速擴張' : '快速收縮'),
        detail: '過去 4 週' + (key === 'net_liq' ? '淨流動性' : '穩定幣總供應') + (up ? '增加 ' : '減少 ') + fmt(Math.abs(L.stat.d4w) * B) +
          '（相對歷史 ' + fx(L.stat.z4w) + '）。' +
          (key === 'net_liq'
            ? '淨流動性 = 聯儲局資產 − 財政部 TGA − 隔夜逆回購；上升代表銀行體系資金較充裕。'
            : '穩定幣供應反映加密市場可動用嘅美元「彈藥」。'),
        caveat: '流動性同資產價格嘅關係唔穩定，只作背景參考。',
        evidence: [{ k: '4 週變動', v: fmt(L.stat.d4w * B, true) }, { k: '相對歷史', v: fx(L.stat.z4w) }],
        refs: {}
      });
    });

    out.sort(function (a, b) { return (b.sev - a.sev) || (b.score - a.score); });
    return out;
  }

  /* ================= 數據健康 ================= */
  function health(ctx) {
    var snap = ctx.snap, meta = snap.meta || {};
    var issues = [];
    var mkts = Object.keys(ctx.model.markets).map(function (id) { return ctx.model.markets[id]; });
    var usable = config.MARKETS.filter(function (c) { return ctx.eligible(c.id, 'lev').ok; }).length;
    config.MARKETS.forEach(function (c) {
      var mk = ctx.model.markets[c.id];
      if (!mk) { issues.push({ level: 'warn', text: c.zh + '：冇 CFTC 數據' }); return; }
      mk.issues.forEach(function (t) { issues.push({ level: mk.scaleOk ? 'info' : 'warn', text: c.zh + '：' + t }); });
    });
    var assets = ctx.assetStats();
    var assetsOk = assets.filter(function (a) { return a.ok; }).length;
    assets.forEach(function (a) { if (!a.ok) issues.push({ level: 'warn', text: a.zh + '（' + a.sym + '）：' + a.reason }); });
    var lastPrice = '';
    assets.forEach(function (a) { if (a.ok && a.lastDate > lastPrice) lastPrice = a.lastDate; });
    var liq = ctx.liquidity(), lastLiq = '';
    Object.keys(liq).forEach(function (k) { if (liq[k].stat && liq[k].stat.date > lastLiq) lastLiq = liq[k].stat.date; });
    var ref = (meta.generatedAt || '').slice(0, 10) || lastPrice || ctx.latestCot;
    var cotAge = (ref && ctx.latestCot) ? E.daysBetween(ctx.latestCot, ref) : null;
    var cs = (meta.sources || []);
    var statuses = {};
    cs.forEach(function (s) { statuses[s.id] = s; });
    (ctx.model.notes || []).forEach(function (t) { issues.push({ level: 'info', text: t }); });
    return {
      demo: meta.mode === 'demo',
      generatedAt: meta.generatedAt || null,
      sources: cs,
      asOf: { cot: ctx.latestCot, prices: lastPrice || null, liquidity: lastLiq || null },
      cotAgeDays: cotAge,
      stale: cotAge != null && cotAge > 14,
      coverage: { marketsTotal: config.MARKETS.length, marketsUsable: usable, marketsLoaded: mkts.length,
                  assetsTotal: assets.length, assetsOk: assetsOk, liquidity: Object.keys(liq).length },
      issues: issues
    };
  }

  return { build: build, health: health, KINDS: KINDS };
});
