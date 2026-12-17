'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const src = (f) => require(path.join(__dirname, '..', 'src', f));
const config = src('config.js');
const E = src('engine.js');
const S = src('signals.js');
const demo = src('demo.js');

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} ≠ ${b}`);

/* ---------- 格式化 ---------- */
test('fmtUSD：B 模式', () => {
  assert.equal(E.fmtUSD(12.34e9, 'B'), '$12.3B');
  assert.equal(E.fmtUSD(-36.2e9, 'B'), '−$36.2B');
  assert.equal(E.fmtUSD(1.5e12, 'B'), '$1.5T');
  assert.equal(E.fmtUSD(123e9, 'B'), '$123B');
  assert.equal(E.fmtUSD(7.5e6, 'B'), '$8M');
  assert.equal(E.fmtUSD(5e9, 'B', { plus: true }), '+$5B');
  assert.equal(E.fmtUSD(0, 'B'), '$0');
  assert.equal(E.fmtUSD(NaN, 'B'), '—');
});

test('fmtUSD：億模式（1 億 = 10^8；$1B = 10 億）', () => {
  assert.equal(E.fmtUSD(36.2e9, 'yi'), '362億');
  assert.equal(E.fmtUSD(-1e9, 'yi'), '−10億');
  assert.equal(E.fmtUSD(1.5e12, 'yi'), '1.5萬億');
  assert.equal(E.fmtUSD(3.5e8, 'yi', { unit: true }), '3.5億美元');
  assert.equal(E.fmtUSD(5e7, 'yi'), '5,000萬');
});

test('percentileRank', () => {
  assert.equal(E.percentileRank([1, 2, 3, 4], 5), 100);
  assert.equal(E.percentileRank([1, 2, 3, 4], 0), 0);
  assert.equal(E.percentileRank([1, 2, 3, 4], 2.5), 50);
  assert.equal(E.percentileRank([1, 2, 2, 3], 2), 50);
});

/* ---------- COT 資金流計算 ---------- */
const cfg = { id: 'T', zh: 'T', bucket: 'us_equity', vpp: 50, unit: [0, 1e12] };
const wk = (i) => E.addDays('2026-01-06', i * 7);

function market(rows) { return E.prepareMarket({ id: 'T', rows }, cfg); }

test('資金流 = 每週 Δ淨張數 × 合約價值 × 當週價格', () => {
  const mk = market([
    { d: wk(0), oi: 1000, px: 100, lev: [100, 50] },   // net 50
    { d: wk(1), oi: 1000, px: 110, lev: [110, 50] },   // net 60
    { d: wk(2), oi: 1000, px: 120, lev: [100, 70] }    // net 30
  ]);
  const ser = E.buildGroupSeries(mk, 'lev');
  assert.equal(ser.length, 3);
  assert.equal(ser[0].flow, null);                      // 第一週冇上週可比較
  near(ser[1].flow, (60 - 50) * 50 * 110);              // +55,000
  near(ser[2].flow, (30 - 60) * 50 * 120);              // −180,000
  near(E.windowFlow(ser, 1).flow, -180000);
  near(E.windowFlow(ser, 2).flow, -125000);
  near(E.windowFlow(ser, 99).flow, -125000);            // 窗口大過數據：用晒可用嘅週數
  near(ser[2].notional, 30 * 50 * 120);
});

test('prepare 唔會改動傳入嘅 snapshot', () => {
  const rows = [{ d: wk(0), oi: 10, px: 100, lev: [1, 0] }, { d: wk(1), oi: 10, px: null, lev: [2, 0] }];
  const before = JSON.stringify(rows);
  E.prepareMarket({ id: 'T', rows }, cfg);
  assert.equal(JSON.stringify(rows), before);
});

test('價格升跌唔會被當成資金流（淨張數唔變 → 資金流 0，但名義值變）', () => {
  const mk = market([
    { d: wk(0), oi: 1000, px: 100, lev: [100, 50] },
    { d: wk(1), oi: 1000, px: 150, lev: [100, 50] },
    { d: wk(2), oi: 1000, px: 200, lev: [100, 50] }
  ]);
  const ser = E.buildGroupSeries(mk, 'lev');
  assert.equal(E.windowFlow(ser, 2).flow, 0);
  assert.ok(ser[2].notional > ser[0].notional * 1.9);
});

test('價格缺失：用前一個價格補位（≤14 日），並記低', () => {
  const mk = market([
    { d: wk(0), oi: 1000, px: 100, lev: [100, 50] },
    { d: wk(1), oi: 1000, px: null, lev: [110, 50] },
    { d: wk(2), oi: 1000, px: 120, lev: [110, 50] }
  ]);
  assert.equal(mk.filled, 1);
  const ser = E.buildGroupSeries(mk, 'lev');
  near(ser[1].flow, 10 * 50 * 100);                      // 用咗 100
  assert.ok(mk.issues.some((t) => t.includes('補位')));
});

test('冇價格嘅市場：唔可以用嚟計資金流', () => {
  const mk = E.prepareMarket({ id: 'GC', rows: [{ d: wk(0), oi: 1, px: null, lev: [1, 0] }, { d: wk(1), oi: 1, px: null, lev: [2, 0] }] }, config.marketById.GC);
  assert.equal(mk.scaleOk, false);
  assert.ok(mk.issues[0].includes('冇價格'));
});

test('單位偵測：單張合約價值超出合理範圍 → 標記可疑', () => {
  const gc = config.marketById.GC;   // vpp 100，合理 10萬–90萬 美元
  const good = E.prepareMarket({ id: 'GC', rows: [{ d: wk(0), oi: 1, px: 2700, lev: [1, 0] }] }, gc);
  const bad = E.prepareMarket({ id: 'GC', rows: [{ d: wk(0), oi: 1, px: 27, lev: [1, 0] }] }, gc);
  assert.equal(good.scaleOk, true);
  assert.equal(bad.scaleOk, false);
  assert.ok(bad.issues[0].includes('單位'));
});

test('rollingZ：最新一個窗口極端 → z 大', () => {
  const flows = Array.from({ length: 100 }, (_, i) => (i % 2 ? 1 : -1));
  flows[99] = 50;
  const r = E.rollingZ({ flows }, 1);
  assert.ok(r.z > 10);
  assert.equal(E.rollingZ({ flows: [1, 2, 3] }, 4), null);   // 歷史太短
});

/* ---------- 按比例配對 ---------- */
function linkSum(al, key, id) { return al.links.filter((l) => l[key] === id).reduce((s, l) => s + l.value, 0); }

test('allocate：賣出 > 買入 → 加「離場」節點，每個節點進出相等', () => {
  const al = E.allocate([
    { bucket: 'a', flow: -60 }, { bucket: 'b', flow: -40 }, { bucket: 'c', flow: 30 }, { bucket: 'd', flow: 50 }
  ]);
  assert.equal(al.total, 100);
  assert.equal(al.out, 100);
  assert.equal(al.inn, 80);
  assert.ok(al.buyers.find((x) => x.id === '__exit' && x.value === 20));
  near(al.links.find((l) => l.from === 'a' && l.to === 'd').value, 60 * 50 / 100);
  al.sellers.forEach((s) => near(linkSum(al, 'from', s.id), s.value));
  al.buyers.forEach((t) => near(linkSum(al, 'to', t.id), t.value));
});

test('allocate：買入 > 賣出 → 加「新增資金」節點', () => {
  const al = E.allocate([{ bucket: 'a', flow: -10 }, { bucket: 'c', flow: 30 }]);
  const nw = al.sellers.find((x) => x.id === '__new');
  assert.equal(nw.value, 20);
  assert.equal(al.total, 30);
  al.buyers.forEach((t) => near(linkSum(al, 'to', t.id), t.value));
});

test('allocate：exclude、零、非數字、單邊', () => {
  const al = E.allocate([{ bucket: 'a', flow: -10 }, { bucket: 'r', flow: 999 }, { bucket: 'z', flow: 0 }, { bucket: 'n', flow: NaN }], { exclude: ['r'] });
  assert.equal(al.buyers.length, 1);                      // 只有「離場」
  assert.equal(al.buyers[0].id, '__exit');
  assert.equal(E.allocate([]).links.length, 0);
  const onlyBuy = E.allocate([{ bucket: 'c', flow: 5 }]);
  assert.equal(onlyBuy.sellers[0].id, '__new');
});

/* ---------- ETF 價量指標 ---------- */
test('assetStat：報酬、成交額比、CMF', () => {
  const n = 120, t = [], c = [], h = [], l = [], v = [];
  for (let i = 0; i < n; i++) {
    t.push(E.addDays('2026-01-01', i));
    c.push(100 + i); h.push(100 + i); l.push(99 + i);   // 收市 = 最高 → CMF = +1
    v.push(i >= n - 5 ? 3000 : 1000);                     // 最近 5 日放量
  }
  const st = E.assetStat({ t, c, h, l, v }, { sym: 'X', zh: 'X', cls: '美股' });
  assert.equal(st.ok, true);
  near(st.ret.w1, c[n - 1] / c[n - 6] - 1);
  near(st.ret.m1, c[n - 1] / c[n - 22] - 1);
  near(st.cmf, 1);
  assert.ok(st.turnRatio > 1.9 && st.turnRatio < 3);    // 5 日 3000 對 60 日平均
  assert.equal(st.spark.length, 60);
  assert.equal(E.assetStat({ t: ['2026-01-01'], c: [1], v: [1] }, { sym: 'X', zh: 'X', cls: 'x' }).ok, false);
});

test('liqStat：變動同百分位', () => {
  const pts = [];
  for (let i = 0; i < 200; i++) pts.push([E.addDays('2025-01-01', i * 7), 100 + i]);
  const s = E.liqStat(pts);
  assert.equal(s.last, 299);
  near(s.d4w, 4);                                        // 4 週前 = 往前 4 個點
  assert.ok(s.pct5y > 95);
});

/* ---------- 示範數據 + 整合 ---------- */
const snap = demo.generate({ today: '2026-12-17' });
const ctx = E.prepare(snap);

test('示範數據：可重現、標明係 demo、格式正確', () => {
  // 不用 deepEqual：比較 1.6MB 嘅巢狀數據好食記憶體
  assert.equal(JSON.stringify(demo.generate({ today: '2026-12-17' })), JSON.stringify(snap));
  assert.notEqual(JSON.stringify(demo.generate({ today: '2026-12-17', seed: 7 })), JSON.stringify(snap));
  assert.equal(snap.meta.mode, 'demo');
  assert.equal(ctx.latestCot, '2026-12-08');           // 星期二；星期五先公佈
  assert.equal(new Date(ctx.latestCot).getUTCDay(), 2);
  assert.equal(snap.cot.markets.length, config.MARKETS.length);
  snap.cot.markets.forEach((m) => {
    assert.ok(m.rows.length > 300);
    m.rows.forEach((r) => { assert.ok(r.lev[0] >= 0 && r.lev[1] >= 0, `${m.id} lev 為負`); });
  });
});

test('示範數據：所有市場單位通過檢查（冇被誤排除）', () => {
  config.MARKETS.forEach((c) => assert.equal(ctx.eligible(c.id, 'lev').ok, true, c.id + ' 被排除'));
});

test('bucketFlows：bucket 合計 = 旗下市場合計；窗口愈長包含愈多', () => {
  const bf4 = ctx.bucketFlows('lev', 4);
  bf4.forEach((b) => near(b.flow, b.markets.reduce((s, m) => s + m.flow, 0)));
  // 1 週流量 + 之前 3 週 = 4 週流量（用日期獨立計）
  const es = ctx.series('ES', 'lev');
  const w4 = es.slice(-4).reduce((s, r) => s + r.flow, 0);
  near(ctx.bucketFlows('lev', 4).find((b) => b.bucket === 'us_equity').markets.find((m) => m.id === 'ES').flow, w4);
});

test('示範劇情：對沖基金減持美股、增持黃金（驗證流向方向）', () => {
  const bf = ctx.bucketFlows('lev', 8);
  assert.ok(bf.find((b) => b.bucket === 'us_equity').flow < 0);
  assert.ok(bf.find((b) => b.bucket === 'gold').flow > 0);
});

test('資產類別 am 組合：商品冇資管機構數據 → 唔會計入', () => {
  assert.equal(ctx.series('GC', 'am').length, 0);
  assert.ok(ctx.series('ES', 'am').length > 300);
  const gold = ctx.bucketFlows('am', 4).find((b) => b.bucket === 'gold');
  assert.equal(gold.covered, false);
  assert.ok(gold.skipped.length === 1);
});

test('marketRows：欄位齊全，百分位喺 0–100', () => {
  const rows = ctx.marketRows('lev', 4);
  assert.equal(rows.length, config.MARKETS.length);
  rows.forEach((r) => {
    assert.equal(r.ok, true);
    assert.ok(r.pct >= 0 && r.pct <= 100);
    assert.ok(Number.isFinite(r.notional));
    assert.equal(r.spark.length, 52);
  });
});

test('訊號：有轉倉訊號、結構正確、文字冇 undefined/NaN', () => {
  const sig = S.build(ctx, { group: 'lev', weeks: 4 });
  assert.ok(sig.length > 3);
  const rot = sig.find((s) => s.kind === 'rotation');
  assert.ok(rot, '應該有資金轉向訊號');
  assert.ok(rot.title.includes('美股指數') && rot.title.includes('黃金'));
  sig.forEach((s) => {
    assert.ok(S.KINDS[s.kind], '未知 kind ' + s.kind);
    assert.ok([1, 2, 3].includes(s.sev));
    assert.ok(s.title && s.detail);
    assert.ok(!/undefined|NaN|Infinity/.test(s.title + s.detail + JSON.stringify(s.evidence)), s.title);
  });
  for (let i = 1; i < sig.length; i++) assert.ok(sig[i - 1].sev >= sig[i].sev, '訊號要按嚴重度排序');
});

test('訊號：擠迫用語要同淨持倉方向一致（淨空 + 高百分位 ≠ 偏多擠迫）', () => {
  const sig = S.build(ctx, { group: 'lev', weeks: 4 });
  const rows = Object.fromEntries(ctx.marketRows('lev', 4).map((r) => [r.id, r]));
  sig.filter((s) => s.kind === 'crowd').forEach((s) => {
    const r = rows[s.refs.markets[0]];
    if (s.title.includes('偏多擠迫')) assert.ok(r.net > 0, s.title);
    if (s.title.includes('偏空擠迫')) assert.ok(r.net < 0, s.title);
  });
});

test('健康檢查：示範數據標記為 demo；數據完整', () => {
  const h = S.health(ctx);
  assert.equal(h.demo, true);
  assert.equal(h.coverage.marketsUsable, config.MARKETS.length);
  assert.equal(h.coverage.assetsOk, config.ASSETS.length);
  assert.equal(h.stale, false);
});

test('健康檢查：缺市場／單位錯／過期 → 有警告', () => {
  const broken = JSON.parse(JSON.stringify(snap));
  broken.cot.markets = broken.cot.markets.filter((m) => m.id !== 'GC');
  const es = broken.cot.markets.find((m) => m.id === 'ES');
  es.rows.forEach((r) => { r.px = r.px / 100; });
  const c2 = E.prepare(broken);
  const h = S.health(c2);
  assert.ok(h.issues.some((i) => i.text.includes('黃金') && i.text.includes('冇')));
  assert.ok(h.issues.some((i) => i.text.includes('標普500') && i.text.includes('單位')));
  assert.equal(c2.eligible('ES', 'lev').ok, false);
  assert.equal(h.coverage.marketsUsable, config.MARKETS.length - 2);
  // 被排除嘅市場唔會貢獻資金流
  assert.equal(c2.bucketFlows('lev', 4).find((b) => b.bucket === 'gold').covered, false);
});

test('流動性：派生淨流動性 = 聯儲局資產 − TGA − RRP', () => {
  const liq = ctx.liquidity();
  assert.ok(liq.mmf_retail && liq.mmf_total && liq.net_liq);
  const p = liq.net_liq.points.at(-1), at = (k) => liq[k].points.filter((x) => x[0] <= p[0]).at(-1)[1];
  near(p[1], at('fed_assets') - at('tga') - at('rrp'), 1e-6);
  assert.ok(liq.net_liq.stat.last > 1000 && liq.net_liq.stat.last < 12000);
});

test('liqStat：季度數列唔會將 13 週變動當做 4 週變動', () => {
  const q = [];
  for (let i = 0; i < 24; i++) q.push([new Date(Date.UTC(2021, 3 * i, 1)).toISOString().slice(0, 10), 1000 + i * 10]);
  const s = E.liqStat(q);
  assert.equal(s.d4w, null, '4 週前冇數據點（相隔一個季度）→ null');
  assert.equal(s.z4w, null);
  near(s.d13w, 10, 1e-9);
  // 每週數列照常計
  const w = [];
  for (let i = 0; i < 80; i++) w.push([new Date(Date.UTC(2024, 0, 3) + i * 7 * 86400000).toISOString().slice(0, 10), 100 + i]);
  const sw = E.liqStat(w);
  near(sw.d4w, 4, 1e-9);
  near(sw.d13w, 13, 1e-9);
});

/* ---------- 轉倉週（美股指數期貨每季轉倉，新舊合約重疊） ---------- */
// 由 2026-03-03 起每週一行；2026-03-17 係 3 月第三個星期五（03-20）前嗰個星期二 → 轉倉週
const PX = 5000;                                              // ES 單張 = 5000 × 50 = 25 萬美元，喺合理範圍內
const rwk = (i) => E.addDays('2026-02-24', i * 7);       // i=0: 02-24, 1: 03-03, 2: 03-10, 3: 03-17, 4: 03-24, 5: 03-31
function rollRows(opts) {
  opts = opts || {};
  // net：-100, -100, -100, -30(轉倉週失真), -100, -100；px 全部 PX；OI 平穩，轉倉週 +20%
  const nets = opts.nets || [-100, -100, -100, -30, -100, -100];
  const oiJump = opts.oiJump == null ? 0.20 : opts.oiJump;
  return nets.map((n, i) => ({
    d: rwk(i), px: PX,
    oi: Math.round(1000 * (i === 3 ? 1 + oiJump : 1)),
    lev: [Math.max(n, 0), Math.max(-n, 0)]
  }));
}
const idxCfg = Object.assign({}, config.marketById.ES);     // roll: true
const gcCfg = Object.assign({}, config.marketById.GC);      // roll: false

test('轉倉週偵測：季度月份 + OI 單週升 ≥ 8%', () => {
  assert.ok(E.isRollWeek({ d: '2026-03-10', oi: 1000 }, { d: '2026-03-17', oi: 1100 }) > 0.09);
  assert.equal(E.isRollWeek({ d: '2026-03-10', oi: 1000 }, { d: '2026-03-17', oi: 1070 }), null, '升幅 < 8%');
  assert.equal(E.isRollWeek({ d: '2026-04-07', oi: 1000 }, { d: '2026-04-14', oi: 1300 }), null, '非季度月份');
  assert.equal(E.isRollWeek(null, { d: '2026-03-17', oi: 1300 }), null, '冇上一週');
  assert.equal(E.isRollWeek({ d: '2026-03-10', oi: 0 }, { d: '2026-03-17', oi: 1300 }), null, 'OI 缺失／0');
});

test('轉倉週：中間嗰週剔走，淨倉變動歸入下一週（兩週合計），唔令總和失真', () => {
  const mk = E.prepareMarket({ id: 'ES', rows: rollRows() }, idxCfg);
  assert.equal(mk.rows.length, 5, '剔走一週');
  assert.equal(mk.rollDropped.length, 1);
  assert.equal(mk.rollDropped[0].d, rwk(3));
  assert.equal(mk.rollPending, null, '下一週已經出咗，唔係 pending');
  const ser = E.buildGroupSeries(mk, 'lev');
  // 03-10 (net −100) → 03-24 (net −100)：兩週合計變動 0
  const wf = E.windowFlow(ser, 4);
  near(wf.flow, 0);
  assert.equal(wf.from, rwk(0));
  assert.equal(wf.to, rwk(5));
  // 原始數據：轉倉週 +70 × 50 × 100，下一週 −70 × 50 × 100，總和一樣係 0，但單週有極端值
  const raw = E.buildGroupSeries(E.prepareMarket({ id: 'ES', rows: rollRows() }, idxCfg, { roll: false }), 'lev');
  near(raw[3].flow, 70 * 50 * PX);
  near(raw[4].flow, -70 * 50 * PX);
  assert.ok(Math.max.apply(null, ser.map((r) => Math.abs(r.flow || 0))) < 1e-9, '調整後冇單週極端值');
});

test('最新一週係轉倉週：暫時唔計，以上一份報告為準，並記低 pending', () => {
  const rows = rollRows().slice(0, 4);                       // 最後一行就係轉倉週
  const mk = E.prepareMarket({ id: 'ES', rows }, idxCfg);
  assert.equal(mk.rows.length, 3);
  assert.equal(mk.rows[mk.rows.length - 1].d, rwk(2));
  assert.equal(mk.rollPending.d, rwk(3));
  assert.equal(mk.rollPending.usedDate, rwk(2));
  assert.equal(mk.rollPending.id, 'ES');
  assert.equal(mk.rollPending.zh, idxCfg.zh);
  assert.ok(mk.rollPending.jump > 0.19 && mk.rollPending.jump < 0.21);
  const ser = E.buildGroupSeries(mk, 'lev');
  near(E.windowFlow(ser, 1).flow, 0, 1e-9);                  // 最新一週嘅 +70 張失真變動唔計入
  assert.ok(mk.issues.some((t) => t.indexOf('轉倉週') >= 0 && t.indexOf(rwk(3)) >= 0), 'issues 有提及最新轉倉週');
  // 原始數據照樣計入
  const raw = E.prepareMarket({ id: 'ES', rows }, idxCfg, { roll: false });
  assert.equal(raw.rows.length, 4);
  assert.equal(raw.rollPending, null);
  near(E.windowFlow(E.buildGroupSeries(raw, 'lev'), 1).flow, 70 * 50 * PX);
});

test('唔係美股指數期貨（roll:false）就算季度月份 OI 急升都唔處理', () => {
  const mk = E.prepareMarket({ id: 'GC', rows: rollRows() }, gcCfg);
  assert.equal(mk.rows.length, 6);
  assert.equal(mk.rollDropped.length, 0);
  assert.equal(mk.rollPending, null);
});

test('轉倉週日期四隻指數共用：只有一隻 OI 急升，其他三隻同日都剔走', () => {
  const es = rollRows();                                      // ES：+20% → 轉倉週
  const nq = rollRows({ oiJump: 0.04 });                      // NQ：只升 4%，單獨唔會被偵測
  const snap = { schema: 1, meta: {}, cot: { markets: [{ id: 'ES', rows: es }, { id: 'NQ', rows: nq }] }, prices: { series: [] }, liquidity: { series: {} } };
  const ctx = E.prepare(snap);
  assert.deepEqual(Object.keys(ctx.rollDates), [rwk(3)]);
  assert.deepEqual(ctx.rollDates[rwk(3)].by, ['ES']);
  assert.equal(ctx.model.markets.ES.rows.length, 5);
  assert.equal(ctx.model.markets.NQ.rows.length, 5, 'NQ 同日一齊剔走');
  // 單獨睇 NQ（冇共用日期）就唔會剔
  assert.equal(E.prepareMarket({ id: 'NQ', rows: nq }, config.marketById.NQ).rows.length, 6);
  // roll:false → 全部保留
  const rawCtx = E.prepare(snap, { roll: false });
  assert.equal(rawCtx.model.markets.NQ.rows.length, 6);
  assert.equal(Object.keys(rawCtx.rollDates).length, 1, 'rollDates 仍然可以顯示');
});

test('prepare：最新一週係轉倉週 → rollNotes、marketRows、bucketFlows 都帶資料，窗口截至上一份報告', () => {
  const rows = rollRows({ nets: [-100, -100, -90, -30, -100, -100] }).slice(0, 4);
  const snap = { schema: 1, meta: {}, cot: { markets: [{ id: 'ES', rows }] }, prices: { series: [] }, liquidity: { series: {} } };
  const ctx = E.prepare(snap);
  assert.equal(ctx.rollNotes.length, 1);
  assert.equal(ctx.rollNotes[0].id, 'ES');
  assert.equal(ctx.rollNotes[0].d, rwk(3));
  assert.equal(ctx.rollNotes[0].usedDate, rwk(2));
  const row = ctx.marketRows('lev', 1).find((r) => r.id === 'ES');
  assert.equal(row.date, rwk(2), '表內「最新」係上一份報告');
  assert.equal(row.rollPending.d, rwk(3));
  assert.equal(row.rollWeeks, 1);
  assert.equal(row.net, -90);
  const bf = ctx.bucketFlows('lev', 1).find((b) => b.bucket === 'us_equity');
  assert.equal(bf.markets[0].to, rwk(2));
  assert.equal(bf.markets[0].roll.d, rwk(3));
  near(bf.flow, (-90 - -100) * 50 * PX);                    // 剔走轉倉週後，最新一週係 03-10 嘅 +10 張
  // 原始：計入轉倉週
  const raw = E.prepare(snap, { roll: false });
  assert.equal(raw.rollNotes.length, 0);
  near(raw.bucketFlows('lev', 1).find((b) => b.bucket === 'us_equity').flow, (-30 - -90) * 50 * PX);
});

test('轉倉週：唔改動傳入 snapshot；季度月份以外、或升幅唔夠 8% 嘅 OI 變動唔受影響', () => {
  const rows = rollRows();
  const before = JSON.stringify(rows);
  E.prepareMarket({ id: 'ES', rows }, idxCfg);
  assert.equal(JSON.stringify(rows), before);
  // 同樣嘅 OI 急升但喺 4 月 → 唔係轉倉週
  const apr = rollRows().map((r, i) => Object.assign({}, r, { d: E.addDays('2026-03-31', (i - 2) * 7) }));
  assert.equal(E.prepareMarket({ id: 'ES', rows: apr }, idxCfg).rollDropped.length, 0);
  // 升幅 7%：唔夠
  assert.equal(E.prepareMarket({ id: 'ES', rows: rollRows({ oiJump: 0.07 }) }, idxCfg).rollDropped.length, 0);
});
