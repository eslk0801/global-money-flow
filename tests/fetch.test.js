/*
 * 抓取腳本整合測試：喺本機起一個 mock server，扮 CFTC / Yahoo / Stooq / FRED / DefiLlama，
 * 用環境變數 MF_HOST_* 叫 scripts/fetch-data.mjs 改連呢個 server，跑成條流程。
 *
 * 目的：驗證腳本本身（分頁、後備、部分更新、失敗唔寫檔、絕不混入示範數據）冇 bug。
 * ⚠ mock 嘅回應格式係按公開文件砌嘅；真實來源嘅回應有冇偏差，只有連去真實來源先知道。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = require('../src/config.js');
const S = require('../src/sources.js');
const E = require('../src/engine.js');
const SG = require('../src/signals.js');
const demo = require('../src/demo.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'fetch-data.mjs');
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

/* ---------- mock 數據 ---------- */
function lastPublishedTuesday(nowMs) {
  let t = Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), new Date(nowMs).getUTCDate());
  for (let i = 0; i < 14; i++, t -= DAY) if (new Date(t).getUTCDay() === 2 && t + 3 * DAY <= nowMs) return t;
  return t;
}
const END = lastPublishedTuesday(Date.now());
const WEEKS = 140;

function cotRowsFor(cfg, code) {
  const rows = [];
  for (let i = 0; i < WEEKS; i++) {
    const d = iso(END - (WEEKS - 1 - i) * 7 * DAY), oi = 1000000 + i * 100;
    const row = {
      report_date_as_yyyy_mm_dd: d + 'T00:00:00.000', cftc_contract_market_code: code,
      market_and_exchange_names: cfg.like.replace(/%/g, ' X ').replace(/\s+/g, ' ') + ' (MOCK)', open_interest_all: String(oi)
    };
    const lg = String(Math.round(oi * 0.2 + i * 500)), sh = String(Math.round(oi * 0.25));
    if (cfg.report === 'tff') {
      Object.assign(row, { lev_money_positions_long: lg, lev_money_positions_short: sh,
        asset_mgr_positions_long: String(Math.round(oi * 0.3)), asset_mgr_positions_short: String(Math.round(oi * 0.1)),
        dealer_positions_long_all: String(Math.round(oi * 0.2)), dealer_positions_short_all: String(Math.round(oi * 0.3)) });
    } else {
      Object.assign(row, { m_money_positions_long_all: lg, m_money_positions_short_all: sh,
        prod_merc_positions_long: String(Math.round(oi * 0.2)), prod_merc_positions_short: String(Math.round(oi * 0.3)) });
    }
    rows.push(row);
  }
  return rows;
}

function weekdays(fromSec, toSec) {
  const out = [];
  for (let t = Math.floor(fromSec / 86400) * 86400; t <= toSec; t += 86400) {
    const wd = new Date(t * 1000).getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(t);
  }
  return out;
}
function basePrice(sym) {
  const cfg = config.MARKETS.find((m) => m.sym === sym);
  return cfg ? Math.sqrt(cfg.unit[0] * cfg.unit[1]) / cfg.vpp : 100;    // 落喺單位合理範圍中間
}
function yahooChart(sym, p1, p2) {
  const ts = weekdays(p1, p2).map((t) => t + 14.5 * 3600), base = basePrice(sym);
  const close = ts.map((t, i) => +(base * (1 + 0.02 * Math.sin(i / 17))).toFixed(6));
  return { chart: { error: null, result: [{
    meta: { currency: 'USD', symbol: sym, gmtoffset: -18000 }, timestamp: ts,
    indicators: { quote: [{ open: close, high: close.map((c) => c * 1.004), low: close.map((c) => c * 0.996), close, volume: ts.map(() => 12e6) }],
                  adjclose: [{ adjclose: close }] } }] } };
}
function stooqCsv(sym, d1, d2) {
  const a = Date.UTC(+d1.slice(0, 4), +d1.slice(4, 6) - 1, +d1.slice(6, 8)) / 1000, b = Date.UTC(+d2.slice(0, 4), +d2.slice(4, 6) - 1, +d2.slice(6, 8)) / 1000;
  const rows = weekdays(a, b).map((t, i) => { const c = +(100 * (1 + 0.02 * Math.sin(i / 17))).toFixed(4); return `${iso(t * 1000)},${c},${c * 1.004},${c * 0.996},${c},9000000`; });
  return 'Date,Open,High,Low,Close,Volume\n' + rows.join('\n') + '\n';
}
const staleIds = new Set();      // 模擬停更數列：最後一點喺 2021-02
function fredCsv(id, since) {
  const f = config.FRED.find((x) => x.id === id);
  const mid = (f.expect[0] + f.expect[1]) / 2 / f.scale;
  const daily = id === 'RRPONTSYD', quarterly = id === 'MMMFFAQ027S';
  const from = Date.parse(since || '2019-01-01'), lines = ['observation_date,' + id];
  const to = staleIds.has(id) ? Date.UTC(2021, 1, 1) : Date.now() - (quarterly ? 80 : 3) * DAY;
  for (let t = from, i = 0; t <= to; t += DAY) {
    const dt = new Date(t), wd = dt.getUTCDay();
    if (quarterly) { if (dt.getUTCDate() !== 1 || dt.getUTCMonth() % 3 !== 0) continue; }
    else if (daily ? (wd === 0 || wd === 6) : wd !== 3) continue;
    lines.push(`${iso(t)},${i++ % 11 === 5 && !quarterly ? '.' : (mid * (1 + 0.01 * Math.sin(i / 9))).toFixed(1)}`);
  }
  return lines.join('\n') + '\n';
}
function llamaJson() {
  const out = [];
  for (let t = Date.UTC(2019, 0, 1); t <= Date.now() - DAY; t += DAY) {
    const v = 120e9 + (t - Date.UTC(2019, 0, 1)) / DAY * 5e7;
    out.push({ date: String(t / 1000), totalCirculating: { peggedUSD: v }, totalCirculatingUSD: { peggedUSD: v, peggedEUR: 1e9 } });
  }
  return out;
}

/* ---------- mock server ---------- */
const state = { mode: 'ok', failSyms: new Set(), missingCodes: new Set(), altCode: {}, hits: [] };
function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  state.hits.push(u.pathname);
  const send = (code, body, type) => { res.writeHead(code, { 'content-type': type || 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  if (state.mode === 'forbidden') return send(403, 'this session\'s network settings don\'t allow this host', 'text/plain');

  let m;
  if ((m = /^\/resource\/([\w-]+)\.json$/.exec(u.pathname))) {
    const report = m[1] === S.COT_DATASETS.tff ? 'tff' : m[1] === S.COT_DATASETS.disagg ? 'disagg' : null;
    if (!report) return send(404, { message: 'dataset not found' });
    const where = u.searchParams.get('$where') || '';
    let rows = [];
    let mm;
    if ((mm = /cftc_contract_market_code in\(([^)]*)\)/.exec(where))) {
      mm[1].split(',').map((s) => s.replace(/'/g, '').trim()).forEach((code) => {
        const cfg = config.MARKETS.find((c) => c.code === code && c.report === report);
        if (cfg && !state.missingCodes.has(code)) rows.push(...cotRowsFor(cfg, code));
      });
    } else if ((mm = /like '((?:[^']|'')*)'/.exec(where))) {
      const pat = mm[1].replace(/''/g, "'");
      const cfg = config.MARKETS.find((c) => c.report === report && c.like.toUpperCase() === pat);
      if (cfg) rows.push(...cotRowsFor(cfg, state.altCode[cfg.code] || cfg.code));
    }
    const since = /report_date_as_yyyy_mm_dd >= '(\d{4}-\d{2}-\d{2})/.exec(where);
    if (since) rows = rows.filter((r) => r.report_date_as_yyyy_mm_dd.slice(0, 10) >= since[1]);
    rows.sort((a, b) => (a.report_date_as_yyyy_mm_dd < b.report_date_as_yyyy_mm_dd ? -1 : a.report_date_as_yyyy_mm_dd > b.report_date_as_yyyy_mm_dd ? 1 : 0));
    const off = Number(u.searchParams.get('$offset') || 0), lim = Number(u.searchParams.get('$limit') || 1000);
    return send(200, rows.slice(off, off + lim));
  }
  if ((m = /^\/v8\/finance\/chart\/(.+)$/.exec(u.pathname))) {
    const sym = decodeURIComponent(m[1]);
    if (state.failSyms.has(sym)) return send(404, { chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } });
    return send(200, yahooChart(sym, Number(u.searchParams.get('period1')), Number(u.searchParams.get('period2'))));
  }
  if (u.pathname === '/q/d/l/') return send(200, stooqCsv(u.searchParams.get('s'), u.searchParams.get('d1'), u.searchParams.get('d2')), 'text/csv');
  if (u.pathname === '/graph/fredgraph.csv') return send(200, fredCsv(u.searchParams.get('id'), u.searchParams.get('cosd')), 'text/csv');
  if (u.pathname === '/stablecoincharts/all') return send(200, llamaJson());
  return send(404, 'not found', 'text/plain');
}

let server, base;
test.before(async () => {
  server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(r); }));

function run(args, extraEnv) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, {
      MF_HOST_CFTC: base, MF_HOST_YAHOO: base, MF_HOST_STOOQ: base, MF_HOST_FRED: base, MF_HOST_DEFILLAMA: base,
      MF_GAP_MS: '0', MF_PAGE_LIMIT: '400', MF_NO_REEXEC: '1', MF_RETRY_SCALE: '0'
    }, extraEnv || {});
    const p = spawn(process.execPath, [SCRIPT].concat(args), { env });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const kill = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('close', (code) => { clearTimeout(kill); resolve({ code, out }); });
  });
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mf-fetch-'));
const readSnap = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8'));

/* ---------- 測試 ---------- */
const liveDir = tmp();

test('全流程：分頁、LIKE 後備、Stooq 後備，寫出可用嘅真實快照', async () => {
  state.failSyms = new Set(['IBIT']);              // Yahoo 搵唔到 → 轉用 Stooq
  state.missingCodes = new Set(['042601']);        // ZT 嘅代碼查唔到 → 用名稱搵
  state.altCode = { '042601': '042699' };
  const r = await run(['--out', liveDir, '--years', '2']);
  assert.equal(r.code, 0, r.out);

  const snap = readSnap(liveDir);
  assert.equal(snap.meta.mode, 'live');
  assert.equal(snap.schema, config.SCHEMA);
  assert.equal(snap.cot.markets.length, 28, '28 個市場全部載入');
  const sinceN = Math.round((Date.now() - 2 * 365.25 * DAY - END) / (7 * DAY));
  snap.cot.markets.forEach((mk) => {
    assert.ok(mk.rows.length >= 100 && mk.rows.length <= WEEKS, `${mk.id} 有 ${mk.rows.length} 列（分頁要齊）`);
    assert.ok(mk.rows.every((x) => x.px != null), `${mk.id} 每個報告日都要有期貨價格`);
  });
  const lens = new Set(snap.cot.markets.map((m) => m.rows.length));
  assert.equal(lens.size, 1, '每個市場列數一樣 → 分頁冇漏（' + [...lens] + '，約 ' + (-sinceN) + ' 週）');
  assert.ok(snap.cot.markets.find((m) => m.id === 'ZT'), 'ZT 經名稱後備載入');
  assert.equal(snap.cot.markets.find((m) => m.id === 'GC').rows[0].am, null, '商品冇 am');

  assert.equal(snap.prices.series.length, 29);
  const ibit = snap.prices.series.find((s) => s.sym === 'IBIT');
  assert.ok(ibit && ibit.t.length > 300, 'IBIT 經 Stooq 後備載入');
  const spy = snap.prices.series.find((s) => s.sym === 'SPY');
  assert.ok(spy.t.length <= 420 && spy.t.length > 300);
  ['t', 'h', 'l', 'c', 'v', 'adj'].forEach((k) => assert.equal(spy[k].length, spy.t.length));

  assert.deepEqual(Object.keys(snap.liquidity.series).sort(), ['fed_assets', 'mmf_retail', 'mmf_total', 'rrp', 'stable', 'tga']);
  assert.equal(snap.liquidity.series.fed_assets.unit, 'USD bn');
  const walcl = snap.liquidity.series.fed_assets.points;
  assert.ok(walcl[walcl.length - 1][1] > 3000 && walcl[walcl.length - 1][1] < 12000, 'WALCL 已由百萬換做十億');

  const byId = Object.fromEntries(snap.meta.sources.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId).sort(), ['cftc', 'defillama', 'fred', 'yahoo']);
  assert.match(byId.cftc.note, /改用名稱搵到代碼 042699/);
  assert.match(byId.yahoo.note, /Stooq/);
  assert.equal(byId.fred.status, 'ok');
  assert.equal(byId.defillama.status, 'ok');
  assert.ok(['ok', 'partial'].includes(byId.cftc.status) && byId.cftc.asOf === iso(END));

  const js = fs.readFileSync(path.join(liveDir, 'live.js'), 'utf8');
  assert.ok(js.startsWith('window.MF_LIVE = {'));
  assert.deepEqual(JSON.parse(js.replace(/^window\.MF_LIVE = /, '').replace(/;\s*$/, '')).meta.mode, 'live');

  // 交俾 app 自己嘅分析邏輯
  const ctx = E.prepare(snap), h = SG.health(ctx);
  assert.equal(h.demo, false);
  assert.equal(h.coverage.marketsUsable, 28, JSON.stringify(h.issues.filter((i) => i.level === 'warn')));
  assert.equal(h.coverage.assetsOk, 29);
  assert.equal(h.coverage.liquidity, 7, '6 個數列 + 派生嘅淨流動性');
  assert.match(r.out, /可用期貨市場 28\/28/);
});

test('冇數據嘅 hit：每個來源都有被請求', () => {
  const p = new Set(state.hits.map((h) => (h.startsWith('/resource/') ? '/resource' : h.startsWith('/v8/') ? '/v8' : h)));
  ['/resource', '/v8', '/q/d/l/', '/graph/fredgraph.csv', '/stablecoincharts/all'].forEach((x) => assert.ok(p.has(x), x));
});

test('全部被封鎖（403）→ 非 0 結束，唔寫檔', async () => {
  state.mode = 'forbidden';
  const dir = tmp();
  try {
    const r = await run(['--out', dir, '--years', '2']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /所有指定來源都抓取失敗/);
    assert.equal(fs.existsSync(path.join(dir, 'live.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'live.js')), false);
    assert.match(r.out, /HTTP 403/);
  } finally { state.mode = 'ok'; }
});

test('--only fred：其餘部分沿用上次真實快照', async () => {
  const dir = tmp();
  fs.copyFileSync(path.join(liveDir, 'live.json'), path.join(dir, 'live.json'));
  const before = readSnap(dir);
  const r = await run(['--out', dir, '--only', 'fred', '--years', '2']);
  assert.equal(r.code, 0, r.out);
  const snap = readSnap(dir);
  assert.equal(snap.cot.markets.length, before.cot.markets.length);
  assert.equal(snap.prices.series.length, before.prices.series.length);
  assert.equal(JSON.stringify(snap.cot), JSON.stringify(before.cot), 'CFTC 部分原封不動');
  assert.ok(snap.liquidity.series.stable, '穩定幣沿用');
  const byId = Object.fromEntries(snap.meta.sources.map((s) => [s.id, s]));
  assert.match(byId.cftc.note, /^沿用上次快照/);
  assert.equal(byId.fred.status, 'ok');
});

test('--only：冇 live.json（唔入 git）時，改讀 live.js 沿用', async () => {
  const dir = tmp();
  fs.copyFileSync(path.join(liveDir, 'live.js'), path.join(dir, 'live.js'));
  const before = readSnap(liveDir);
  const r = await run(['--out', dir, '--only', 'defillama', '--years', '2']);
  assert.equal(r.code, 0, r.out);
  const snap = readSnap(dir);
  assert.equal(snap.cot.markets.length, 28);
  assert.equal(snap.prices.series.length, before.prices.series.length);
  assert.ok(snap.liquidity.series.fed_assets && snap.liquidity.series.stable, 'FRED 沿用 + 穩定幣更新');
});

test('上次係示範快照 → 唔沿用（絕不混入示範數據）', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'live.json'), JSON.stringify(demo.generate({ today: iso(Date.now()) })));
  const r = await run(['--out', dir, '--only', 'defillama', '--years', '2']);
  assert.equal(r.code, 0, r.out);
  const snap = readSnap(dir);
  assert.equal(snap.meta.mode, 'live');
  assert.equal(snap.cot.markets.length, 0);
  assert.equal(snap.prices.series.length, 0);
  assert.deepEqual(Object.keys(snap.liquidity.series), ['stable']);
  const byId = Object.fromEntries(snap.meta.sources.map((s) => [s.id, s]));
  assert.equal(byId.cftc.status, 'missing');
  assert.equal(byId.yahoo.status, 'missing');
  assert.equal(byId.defillama.status, 'ok');
  assert.ok(!/示範/.test(JSON.stringify(snap)), '快照入面唔應該有「示範」字眼');
});

test('停更嘅 FRED 數列會被排除並標明（唔會當最新顯示）', async () => {
  staleIds.add('WRMFNS');
  const dir = tmp();
  try {
    const r = await run(['--out', dir, '--only', 'fred', '--years', '2']);          // 2 年範圍內冇任何數據點（header only）
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /零售貨幣基金（每週）（WRMFNS）：.*冇數據，數列可能已停更，已略過/);
    const dir6 = tmp();
    const r6 = await run(['--out', dir6, '--only', 'fred', '--years', '6']);        // 6 年範圍內有舊數據點 → 過期檢查
    assert.equal(r6.code, 0, r6.out);
    assert.match(r6.out, /零售貨幣基金（每週）（WRMFNS）：最新一點係 2021-0.*已略過/);
    assert.equal(readSnap(dir6).liquidity.series.mmf_retail, undefined);
    const snap = readSnap(dir);
    assert.equal(snap.liquidity.series.mmf_retail, undefined, '停更數列唔寫入');
    assert.ok(snap.liquidity.series.fed_assets && snap.liquidity.series.mmf_total);
    const fred = snap.meta.sources.find((s) => s.id === 'fred');
    assert.equal(fred.status, 'partial');
    assert.match(fred.note, /WRMFNS.*停更/);
  } finally { staleIds.delete('WRMFNS'); }
});

test('--dry 唔寫檔；未知來源會拒絕', async () => {
  const dir = tmp();
  const r = await run(['--out', dir, '--only', 'defillama', '--dry']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(path.join(dir, 'live.json')), false);
  const bad = await run(['--only', 'nope']);
  assert.equal(bad.code, 2);
  assert.match(bad.out, /未知來源/);
});
