/*
 * 解析層測試。
 *
 * ⚠ 呢度嘅樣本係按各來源公開文件砌嘅「樣本」，唔係真實回應嘅逐字拷貝。
 *   佢哋證明：解析器對「文件講嘅格式」處理正確，並且對異常輸入會報錯而唔係靜靜雞估。
 *   真實回應有冇偏差，要連到真實來源先知（scripts/fetch-data.mjs 會打印欄位同覆蓋率警告）。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config.js');
const S = require('../src/sources.js');
const E = require('../src/engine.js');

const utc = (y, m, d, h, mi) => Math.floor(Date.UTC(y, m - 1, d, h || 0, mi || 0) / 1000);

/* ================= Yahoo ================= */
test('Yahoo：按交易所時區換日期、略過空收市價、補 adj', () => {
  const json = { chart: { error: null, result: [{
    meta: { currency: 'USD', symbol: 'SPY', gmtoffset: -18000 },
    timestamp: [utc(2024, 12, 9, 14, 30), utc(2024, 12, 10, 14, 30), utc(2024, 12, 11, 14, 30), utc(2024, 12, 12, 14, 30)],
    indicators: {
      quote: [{ high: [603, 604, null, 607], low: [599, 600, null, 603], close: [601.1, 603.2, null, 605.5], volume: [5e7, 6e7, null, 4e7] }],
      adjclose: [{ adjclose: [600.5, 602.6, null, 605] }]
    } }] } };
  const s = S.parseYahooChart(json, 'SPY');
  assert.deepEqual(s.t, ['2024-12-09', '2024-12-10', '2024-12-12']);
  assert.deepEqual(s.c, [601.1, 603.2, 605.5]);
  assert.deepEqual(s.adj, [600.5, 602.6, 605]);
  assert.deepEqual(s.v, [5e7, 6e7, 4e7]);
  assert.equal(s.currency, 'USD');
});

test('Yahoo：UTC 凌晨嘅 bar 按 gmtoffset 歸返前一日（美東）', () => {
  const json = { chart: { result: [{ meta: { gmtoffset: -18000 }, timestamp: [utc(2024, 12, 10, 2, 0)],
    indicators: { quote: [{ close: [100], high: [101], low: [99], volume: [1] }] } }] } };
  assert.deepEqual(S.parseYahooChart(json, 'X').t, ['2024-12-09']);
});

test('Yahoo：缺 high/low/volume/adj 時用收市價／0 補位；同日重覆取後者', () => {
  const ts = utc(2024, 12, 9, 14, 30);
  const json = { chart: { result: [{ meta: { gmtoffset: 0 }, timestamp: [ts, ts + 3600],
    indicators: { quote: [{ close: [10, 11] }] } }] } };
  const s = S.parseYahooChart(json, 'X');
  assert.equal(s.t.length, 1);
  assert.deepEqual([s.c[0], s.h[0], s.l[0], s.v[0], s.adj[0]], [11, 11, 11, 0, 11]);
});

test('Yahoo：錯誤回應會報錯並帶原因', () => {
  assert.throws(() => S.parseYahooChart({ chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } }, 'ZZZ'),
    /ZZZ.*No data found/);
  assert.throws(() => S.parseYahooChart({}, 'ZZZ'), /格式唔啱/);
  assert.throws(() => S.parseYahooChart({ chart: { result: [{ meta: {} }] } }, 'ZZZ'), /冇價格數據/);
});

test('Yahoo：未收市嘅最後一支日線會被剪走，收市後先保留', () => {
  const mk = () => ({ sym: 'SPY', t: ['2024-12-09', '2024-12-10'], h: [1, 2], l: [1, 2], c: [1, 2], v: [1, 2], adj: [1, 2] });
  const before = S.dropIncompleteUS(mk(), Date.parse('2024-12-10T18:00:00Z'));
  assert.deepEqual(before.t, ['2024-12-09']);
  assert.equal(before.c.length, 1);
  const after = S.dropIncompleteUS(mk(), Date.parse('2024-12-10T22:00:00Z'));
  assert.deepEqual(after.t, ['2024-12-09', '2024-12-10']);
  assert.deepEqual(S.dropIncompleteUS({ t: [], h: [], l: [], c: [], v: [], adj: [] }, Date.now()).t, []);
});

test('Yahoo／Stooq／FRED 網址', () => {
  const y = new URL(S.yahooUrl('ES=F', '2020-01-01', '2020-02-01'));
  assert.equal(y.host, 'query1.finance.yahoo.com');
  assert.equal(y.pathname, '/v8/finance/chart/ES%3DF');
  assert.equal(y.searchParams.get('interval'), '1d');
  assert.equal(y.searchParams.get('period1'), String(utc(2020, 1, 1)));
  assert.equal(y.searchParams.get('period2'), String(utc(2020, 2, 1) + 86400));
  const st = new URL(S.stooqUrl('SPY', '2020-01-01', '2020-02-01'));
  assert.equal(st.searchParams.get('s'), 'spy.us');
  assert.equal(st.searchParams.get('d1'), '20200101');
  const f = new URL(S.fredUrl('WALCL', '2019-05-01'));
  assert.equal(f.pathname, '/graph/fredgraph.csv');
  assert.equal(f.searchParams.get('id'), 'WALCL');
  assert.equal(f.searchParams.get('cosd'), '2019-05-01');
  assert.equal(new URL(S.stablecoinUrl()).pathname, '/stablecoincharts/all');
});

/* ================= Stooq ================= */
test('Stooq：日線 CSV；冇數據嘅回應會報錯', () => {
  const csv = 'Date,Open,High,Low,Close,Volume\n2024-12-09,600,603,599,601.1,50000000\n2024-12-10,601,604,600,603.2,60000000\n';
  const s = S.parseStooqCsv(csv, 'SPY');
  assert.deepEqual(s.t, ['2024-12-09', '2024-12-10']);
  assert.deepEqual(s.c, [601.1, 603.2]);
  assert.deepEqual(s.adj, s.c);
  assert.equal(s.v[1], 60000000);
  assert.throws(() => S.parseStooqCsv('No data', 'SPY'), /唔係日線 CSV/);
  assert.throws(() => S.parseStooqCsv('', 'SPY'), /唔係日線 CSV/);
});

/* ================= FRED ================= */
test('FRED：新舊標題都認；"." 缺值略過；結果遞增', () => {
  const a = S.parseFredCsv('observation_date,WALCL\n2024-12-04,6900000\n2024-11-27,.\n2024-11-20,6950000\n', 'WALCL');
  assert.deepEqual(a, [['2024-11-20', 6950000], ['2024-12-04', 6900000]]);
  const b = S.parseFredCsv('DATE,RRPONTSYD\n2024-12-04,120.5\n2024-12-05,\n', 'RRPONTSYD');
  assert.deepEqual(b, [['2024-12-04', 120.5]]);
  assert.throws(() => S.parseFredCsv('<html>Error</html>', 'X'), /唔似 CSV/);
  assert.throws(() => S.parseFredCsv('', 'X'), /唔似 CSV/);
  assert.deepEqual(S.parseFredCsv('observation_date,WIMFNS\n', 'WIMFNS'), [], '只有標題行 = 有效但冇數據');
});

/* ================= DefiLlama ================= */
test('DefiLlama：各幣種嘅 USD 總額相加，換做十億美元；壞資料略過', () => {
  const json = [
    { date: String(utc(2024, 12, 1)), totalCirculating: { peggedUSD: 1 }, totalCirculatingUSD: { peggedUSD: 190e9, peggedEUR: 1e9 } },
    { date: String(utc(2024, 12, 2)), totalCirculating: { peggedUSD: 195e9 } },
    { date: String(utc(2024, 12, 3)), totalCirculatingUSD: {} },
    { date: 'abc', totalCirculatingUSD: { peggedUSD: 5e9 } }
  ];
  const pts = S.parseStablecoins(json);
  assert.deepEqual(pts, [['2024-12-01', 191], ['2024-12-02', 195]]);
  assert.throws(() => S.parseStablecoins({ message: 'oops' }), /唔係陣列/);
});

/* ================= 數列工具 ================= */
test('scalePoints／trimSince／checkRange', () => {
  assert.deepEqual(S.scalePoints([['2024-01-01', 7000000]], 0.001), [['2024-01-01', 7000]]);
  assert.deepEqual(S.trimSince([['2019-01-01', 1], ['2020-01-01', 2]], '2019-06-01'), [['2020-01-01', 2]]);
  assert.equal(S.checkRange([['2024-01-01', 7000]], [3000, 12000]).ok, true);
  const bad = S.checkRange([['2024-01-01', 7000000]], [3000, 12000]);
  assert.equal(bad.ok, false);
  assert.match(bad.why, /單位可能唔啱/);
  assert.equal(S.checkRange([], [1, 2]).ok, false);
});

test('checkFresh：停更嘅數列會被識破', () => {
  const pts = [['2021-01-25', 1], ['2021-02-01', 2]];
  const f = S.checkFresh(pts, 75, '2026-12-17');
  assert.equal(f.ok, false);
  assert.match(f.why, /已停更/);
  assert.equal(S.checkFresh([['2026-12-10', 1]], 21, '2026-12-17').ok, true);
  assert.equal(S.checkFresh([['2026-12-10', 1]], 21, '2026-12-17').age, 7);
  assert.equal(S.checkFresh([], 21, '2026-12-17').ok, false);
});

/* ================= CFTC ================= */
const TFF_KEYS = ['id', 'report_date_as_yyyy_mm_dd', 'market_and_exchange_names', 'cftc_contract_market_code', 'open_interest_all',
  'dealer_positions_long_all', 'dealer_positions_short_all', 'asset_mgr_positions_long', 'asset_mgr_positions_short',
  'lev_money_positions_long', 'lev_money_positions_short', 'other_rept_positions_long'];
const DIS_KEYS = ['report_date_as_yyyy_mm_dd', 'cftc_contract_market_code', 'open_interest_all',
  'prod_merc_positions_long', 'prod_merc_positions_short', 'swap_positions_long_all', 'swap__positions_short_all',
  'm_money_positions_long_all', 'm_money_positions_short_all'];

test('CFTC：欄位對應（TFF／Disaggregated，有冇 _all 後綴都認）', () => {
  const t = S.resolveCotFields(TFF_KEYS, 'tff');
  assert.deepEqual(t.lev, ['lev_money_positions_long', 'lev_money_positions_short']);
  assert.deepEqual(t.am, ['asset_mgr_positions_long', 'asset_mgr_positions_short']);
  assert.deepEqual(t.dl, ['dealer_positions_long_all', 'dealer_positions_short_all']);
  assert.equal(t.oi, 'open_interest_all');
  const d = S.resolveCotFields(DIS_KEYS, 'disagg');
  assert.deepEqual(d.lev, ['m_money_positions_long_all', 'm_money_positions_short_all']);
  assert.deepEqual(d.dl, ['prod_merc_positions_long', 'prod_merc_positions_short']);
  assert.equal(d.am, null, '商品冇 Asset Manager');
});

test('CFTC：搵唔到關鍵欄位會報錯，並列出實際見到嘅欄位', () => {
  assert.throws(() => S.resolveCotFields(['report_date_as_yyyy_mm_dd', 'open_interest_all', 'foo_long', 'foo_short'], 'tff'),
    (e) => /Leveraged Funds/.test(e.message) && /foo_long/.test(e.message));
  assert.throws(() => S.resolveCotFields(['x'], 'nope'), /未知報告類型/);
});

function tffRow(code, d, o) {
  return Object.assign({ report_date_as_yyyy_mm_dd: d + 'T00:00:00.000', cftc_contract_market_code: code,
    market_and_exchange_names: 'E-MINI S&P 500 - CHICAGO MERCANTILE EXCHANGE', open_interest_all: '2,000,000',
    lev_money_positions_long: '300000', lev_money_positions_short: '350000',
    asset_mgr_positions_long: '500000', asset_mgr_positions_short: '200000',
    dealer_positions_long_all: '250000', dealer_positions_short_all: '400000' }, o || {});
}

test('CFTC：字串轉數字、按代碼分組、日期遞增、同日取後者', () => {
  const rows = [
    tffRow('13874A', '2024-12-10'),
    tffRow('13874A', '2024-12-03', { lev_money_positions_long: '310000' }),
    tffRow('13874A', '2024-12-03', { lev_money_positions_long: '320000' }),     // 同日重覆
    tffRow('209742', '2024-12-03', { market_and_exchange_names: 'NASDAQ MINI - CHICAGO MERCANTILE EXCHANGE' })
  ];
  const p = S.parseCotRows(rows, 'tff');
  assert.deepEqual(Object.keys(p.byCode).sort(), ['13874A', '209742']);
  const es = p.byCode['13874A'];
  assert.deepEqual(es.map((r) => r.d), ['2024-12-03', '2024-12-10']);
  assert.equal(es[0].lev[0], 320000, '同日重覆取後者');
  assert.equal(es[0].oi, 2000000, '千分位逗號要去走');
  assert.deepEqual(es[1].am, [500000, 200000]);
  assert.deepEqual(es[1].dl, [250000, 400000]);
  assert.match(p.names['209742'], /NASDAQ/);
});

test('CFTC：缺數字嘅列略過並計數；空結果唔報錯', () => {
  const p = S.parseCotRows([tffRow('13874A', '2024-12-10'), tffRow('13874A', '2024-12-17', { lev_money_positions_short: '' }),
    tffRow('13874A', 'not-a-date')], 'tff');
  assert.equal(p.byCode['13874A'].length, 1);
  assert.equal(p.skipped, 2);
  const e = S.parseCotRows([], 'tff');
  assert.deepEqual(e.byCode, {});
  assert.throws(() => S.parseCotRows({ error: true, message: 'Query coordinator error' }, 'tff'), /唔係陣列/);
});

test('CFTC：Disaggregated 冇 am，dl = Producer/Merchant', () => {
  const row = { report_date_as_yyyy_mm_dd: '2024-12-10T00:00:00.000', cftc_contract_market_code: '088691', open_interest_all: '500000',
    m_money_positions_long_all: '200000', m_money_positions_short_all: '40000',
    prod_merc_positions_long: '30000', prod_merc_positions_short: '180000' };
  const r = S.parseCotRows([row], 'disagg').byCode['088691'][0];
  assert.deepEqual(r.lev, [200000, 40000]);
  assert.equal(r.am, null);
  assert.deepEqual(r.dl, [30000, 180000]);
});

test('CFTC：常識檢查（長短倉唔可以大過未平倉）', () => {
  const good = [{ oi: 1000, lev: [300, 200] }, { oi: 1100, lev: [310, 190] }];
  assert.equal(S.cotSanity(good).ok, true);
  const bad = [{ oi: 1000, lev: [5000, 200] }, { oi: 1100, lev: [6000, 190] }];
  assert.equal(S.cotSanity(bad).ok, false);
  assert.equal(S.cotSanity([]).ok, false);
});

test('CFTC：attachPrices 取「報告日或之前」最近收市價；相隔太遠為 null；唔改動輸入', () => {
  const rows = [{ d: '2024-12-03', oi: 1, lev: [1, 1] }, { d: '2024-12-10', oi: 1, lev: [1, 1] }, { d: '2024-12-24', oi: 1, lev: [1, 1] }];
  const px = { t: ['2024-12-02', '2024-12-03', '2024-12-06', '2024-12-12'], c: [10, 11, 12, 13] };
  const r = S.attachPrices(rows, px, 5);
  assert.deepEqual(r.rows.map((x) => x.px), [11, 12, null]);   // 12-10 → 12-06（相隔 4 日）；12-24 → 12-12 相隔 12 日 → null
  assert.equal(r.missing, 1);
  assert.equal(rows[0].px, undefined, '唔可以改動輸入');
  assert.deepEqual(S.attachPrices(rows, undefined, 5).rows.map((x) => x.px), [null, null, null]);
});

test('CFTC：Socrata 網址（in 清單／LIKE、引號跳脫、分頁）', () => {
  const u = new URL(S.cotUrlByCodes('tff', ['13874A', '209742'], '2019-01-01', { limit: 500, offset: 1000 }));
  assert.equal(u.host, 'publicreporting.cftc.gov');
  assert.equal(u.pathname, '/resource/gpe5-46if.json');
  assert.equal(u.searchParams.get('$where'), "cftc_contract_market_code in('13874A','209742') AND report_date_as_yyyy_mm_dd >= '2019-01-01T00:00:00.000'");
  assert.equal(u.searchParams.get('$limit'), '500');
  assert.equal(u.searchParams.get('$offset'), '1000');
  assert.equal(u.searchParams.get('$order'), 'report_date_as_yyyy_mm_dd');
  assert.equal(new URL(S.cotUrlByCodes('disagg', ['088691'], '2019-01-01')).pathname, '/resource/72hh-3qpy.json');
  const l = new URL(S.cotUrlByLike('tff', "E-mini S&P 500 -%", '2019-01-01'));
  assert.match(l.searchParams.get('$where'), /^upper\(market_and_exchange_names\) like 'E-MINI S&P 500 -%' AND /);
  const q = new URL(S.cotUrlByLike('tff', "O'BRIEN%", '2019-01-01'));
  assert.match(q.searchParams.get('$where'), /like 'O''BRIEN%'/);
  const o = new URL(S.cotUrlByCodes('tff', ['X'], '2019-01-01', { datasets: { tff: 'abcd-1234', disagg: 'x' } }));
  assert.equal(o.pathname, '/resource/abcd-1234.json');
});

/* ================= 由解析到分析：端到端 ================= */
test('解析結果可以直接交俾分析引擎（單位正常、可計資金流）', () => {
  const cfg = config.marketById.ES;
  // 70 週 TFF 列 + 日線期貨價格
  const rows = [], tuesdays = [];
  let t = Date.UTC(2024, 0, 2);
  for (let i = 0; i < 70; i++, t += 7 * 86400000) {
    const d = new Date(t).toISOString().slice(0, 10);
    tuesdays.push(d);
    rows.push(tffRow(cfg.code, d, { lev_money_positions_long: String(300000 + i * 1000), lev_money_positions_short: String(350000 - i * 500) }));
  }
  const cot = S.parseCotRows(rows, 'tff').byCode[cfg.code];
  const px = { t: [], c: [] };
  for (let t2 = Date.UTC(2023, 11, 20); t2 <= Date.UTC(2025, 5, 1); t2 += 86400000) {
    const dt = new Date(t2);
    if (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) continue;
    px.t.push(dt.toISOString().slice(0, 10)); px.c.push(5000 + (t2 - Date.UTC(2023, 11, 20)) / 86400000);
  }
  const withPx = S.attachPrices(cot, px, 5);
  assert.equal(withPx.missing, 0);
  const snap = S.buildSnapshot({
    generatedAt: '2025-05-20T00:00:00Z', sources: [{ id: 'cftc', name: 'CFTC', status: 'ok', asOf: tuesdays[69], note: '' }],
    markets: [{ id: 'ES', label: 'ES', rows: withPx.rows }], series: [], liquidity: {}
  });
  assert.equal(snap.meta.mode, 'live');
  assert.equal(snap.schema, config.SCHEMA);
  const ctx = E.prepare(snap);
  assert.equal(ctx.eligible('ES', 'lev').ok, true);
  const bf = ctx.bucketFlows('lev', 4).find((b) => b.bucket === 'us_equity');
  assert.ok(bf.covered && bf.flow > 0, '淨持倉每週淨增 → 4 週流入應為正');
});
