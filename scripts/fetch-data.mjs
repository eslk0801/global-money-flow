#!/usr/bin/env node
/*
 * 抓取真實數據 → data/live.js（同 data/live.json）。頁面會優先用 live.js；刪咗佢就返去用附帶嘅示範數據。
 *
 *   node scripts/fetch-data.mjs                      全部來源
 *   node scripts/fetch-data.mjs --only fred,defillama  只更新指定來源（其餘沿用上一次嘅真實快照）
 *   node scripts/fetch-data.mjs --dry --verbose        只抓同報告，唔寫檔
 *
 * 選項：--years 6（COT／流動性歷史年數）  --out data  --tff-dataset <id>  --disagg-dataset <id>
 *
 * 來源：CFTC（publicreporting.cftc.gov）、Yahoo Finance（ETF 同期貨價格；失敗時 ETF 用 Stooq 後備）、
 *       FRED（貨幣基金、聯儲局資產負債表）、DefiLlama（穩定幣）。全部係公開免費端點；
 *       Yahoo 係非官方接口，只供個人用途。
 *
 * 原則：
 *  - 唔會混入示範數據。某個來源失敗就喺 meta.sources 標明 error，介面會顯示「冇數據」。
 *  - 所有來源都失敗，就唔寫檔（保留原有快照），並以非 0 狀態結束。
 *  - 抓完會用 app 自己嘅分析邏輯做一次覆蓋率檢查，同打印警告，方便即時發現欄位／單位問題。
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import http from 'node:http';

// 喺要經 proxy 出網嘅環境（有 HTTPS_PROXY），Node 內置 fetch 預設唔會用 proxy，會直接 DNS 解析失敗（ENOTFOUND）。
// Node 22.21+／24+ 支援 NODE_USE_ENV_PROXY，但要喺進程啟動時設定 → 用同一個 script 重新啟動自己一次。
// （冇 proxy、或者已經設定咗，就唔會重啟；MF_NO_REEXEC=1 可以停用。）
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY && !process.env.MF_NO_REEXEC) {
  const r = spawnSync(process.execPath, ['--disable-warning=UNDICI-EHPA', ...process.argv.slice(1)],
    { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
  process.exit(r.status == null ? 1 : r.status);
}

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const config = require(join(root, 'src/config.js'));
const S = require(join(root, 'src/sources.js'));
const E = require(join(root, 'src/engine.js'));
const SG = require(join(root, 'src/signals.js'));

/* ---------------- 參數 ---------------- */
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const ALL = ['cftc', 'yahoo', 'fred', 'defillama'];
const only = opt('only') ? opt('only').split(',').map((s) => s.trim()).filter(Boolean) : ALL;
const verbose = flag('verbose'), dry = flag('dry');
const years = Math.max(2, Math.min(15, Number(opt('years', '6')) || 6));
const outDir = resolve(root, opt('out', 'data'));
const datasets = { tff: opt('tff-dataset', S.COT_DATASETS.tff), disagg: opt('disagg-dataset', S.COT_DATASETS.disagg) };
for (const s of only) if (!ALL.includes(s)) { console.error(`未知來源「${s}」。可用：${ALL.join('、')}`); process.exit(2); }

// Node 22.21+／24.5+：如果環境有 HTTPS_PROXY，就叫內置 fetch 跟用（冇呢個函數嘅版本直接略過）
if (typeof http.setGlobalProxyFromEnv === 'function' && (process.env.HTTPS_PROXY || process.env.https_proxy)) {
  try { http.setGlobalProxyFromEnv(); } catch { /* 唔影響 */ }
}

// 測試用：用環境變數將來源網址改去本機 mock server（MF_HOST_CFTC / _YAHOO / _STOOQ / _FRED / _DEFILLAMA）
for (const k of Object.keys(S.HOSTS)) {
  const v = process.env['MF_HOST_' + k.toUpperCase()];
  if (v) S.HOSTS[k] = v.replace(/\/$/, '');
}

/* ---------------- 工具 ---------------- */
const UA = 'global-money-flow/0.1 (personal research script)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GAP = process.env.MF_GAP_MS != null ? Number(process.env.MF_GAP_MS) : 250;   // 每個請求之間隔幾耐（對來源有禮貌）
const pause = () => sleep(GAP);
const RETRY_SCALE = process.env.MF_RETRY_SCALE != null ? Number(process.env.MF_RETRY_SCALE) : 1;   // 測試時設 0 就唔使等
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const now = Date.now(), today = iso(now);
const since = (() => { const d = new Date(now); d.setUTCFullYear(d.getUTCFullYear() - years); return iso(d.getTime()); })();
const log = (...a) => console.log(...a);
const vlog = (...a) => { if (verbose) console.log('  ·', ...a); };

async function get(url, o = {}) {
  const tries = o.tries || 4;
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      vlog('GET', url);
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: o.accept || '*/*' }, signal: AbortSignal.timeout(o.timeoutMs || 30000) });
      if (res.ok) return res;
      const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
      const err = new Error(`HTTP ${res.status}${body ? '：' + body : ''}`);
      err.retry = res.status === 429 || res.status >= 500;
      err.status = res.status;
      err.retryAfter = Number(res.headers.get('retry-after')) || null;
      throw err;
    } catch (e) {
      last = e;
      if (e.status && !e.retry) break;                                  // 4xx（除 429）唔使重試
      // 429（限流，例如共用出口 IP 被其他人用夠額）退避長啲：3s、6s、12s，有 Retry-After 就跟（上限 20s）
      const wait = e.status === 429 ? Math.min(20000, e.retryAfter ? e.retryAfter * 1000 : 3000 * 2 ** (i - 1)) : 1000 * 2 ** (i - 1);
      if (i < tries) await sleep(RETRY_SCALE * wait);
    }
  }
  const cause = last && last.cause && (last.cause.code || last.cause.message);
  throw new Error(`${new URL(url).host} 連線失敗：${last.message}${cause ? '（' + cause + '）' : ''}`);
}
const getJson = async (url) => (await get(url, { accept: 'application/json' })).json();
const getText = async (url, accept) => (await get(url, { accept: accept || 'text/csv,*/*' })).text();

/** 上一次嘅真實快照（只用嚟「只更新部分來源」）。live.json 唔喺 git 入面，所以冇嘅話就讀 live.js */
function readPrev() {
  const tryRead = (file, parse) => { try { return parse(readFileSync(join(outDir, file), 'utf8')); } catch { return null; } };
  const j = tryRead('live.json', JSON.parse)
    || tryRead('live.js', (t) => JSON.parse(t.replace(/^\s*window\.MF_LIVE\s*=\s*/, '').replace(/;\s*$/, '')));
  return j && j.meta && j.meta.mode === 'live' ? j : null;
}
const prev = readPrev();

/* ---------------- 各來源 ---------------- */
const status = {};     // id → { id, name, status, asOf, note }
const notes = {};      // id → string[]（警告：會令來源狀態變 partial）
const infos = {};      // id → string[]（提示：只寫入備註，唔影響狀態）
const addNote = (id, t) => { (notes[id] = notes[id] || []).push(t); log(`  ⚠ ${t}`); };
const addInfo = (id, t) => { (infos[id] = infos[id] || []).push(t); log(`  ℹ ${t}`); };
const setStatus = (id, st, asOf, extra) => {
  status[id] = { id, name: config.SOURCES[id].name, status: st, asOf: asOf || null,
                 note: [extra].concat(notes[id] || [], infos[id] || []).filter(Boolean).join('；').slice(0, 700) };
};

const markets = [];                 // snapshot.cot.markets
const etfSeries = [];               // snapshot.prices.series
const liquidity = {};               // snapshot.liquidity.series

/* ===== Yahoo：期貨價格（俾 CFTC 換算名義金額用）===== */
// 分兩輪：第一輪失敗（多數係限流 429）嘅，等一陣再試一次。
async function fetchFuturesPrices() {
  const from = S.util.addDays(since, -10);
  const px = {}, lastErr = {};
  let pending = config.MARKETS.slice();
  for (let pass = 1; pass <= 2 && pending.length; pass++) {
    if (pass === 2) { vlog(`${pending.length} 個期貨價格失敗，等 8 秒再試`); await sleep(GAP ? 8000 : 0); }
    const failed = [];
    let okInPass = 0;
    for (let i = 0; i < pending.length; i++) {
      const cfg = pending[i];
      try {
        const s = S.parseYahooChart(await getJson(S.yahooUrl(cfg.sym, from, today)), cfg.sym);
        px[cfg.id] = { t: s.t, c: s.c };
        okInPass++;
        vlog(`${cfg.sym}：${s.t.length} 日，最新 ${s.t[s.t.length - 1]} = ${s.c[s.c.length - 1]}`);
      } catch (e) {
        failed.push(cfg); lastErr[cfg.id] = e;
        if (!okInPass && failed.length >= 4) { failed.push(...pending.slice(i + 1)); pending.slice(i + 1).forEach((c) => { lastErr[c.id] = e; }); break; }   // 一個都冇成功就連續失敗，唔再撞
      }
      await pause();
    }
    pending = failed;
  }
  pending.forEach((cfg) => addNote('cftc', `${cfg.zh}（${cfg.sym}）冇期貨價格：${lastErr[cfg.id].message}`));
  return px;
}

/* ===== CFTC ===== */
const LIMIT = Number(process.env.MF_PAGE_LIMIT) || 5000;
async function fetchSocrata(urlFn) {
  const all = [];
  for (let offset = 0; offset < 200000; offset += LIMIT) {
    const rows = await getJson(urlFn(offset));
    if (!Array.isArray(rows)) throw new Error('CFTC 回應唔係陣列：' + JSON.stringify(rows).slice(0, 160));
    all.push(...rows);
    if (rows.length < LIMIT) break;
    await pause();
  }
  return all;
}
const nameMatches = (cfg, name) => cfg.like.toUpperCase().split('%')
  .map((s) => s.replace(/^[\s-]+|[\s-]+$/g, '')).filter(Boolean).every((p) => String(name).toUpperCase().includes(p));

async function stepCftc() {
  log('· CFTC：持倉報告（Futures Only）');
  const fx = await fetchFuturesPrices();
  let loaded = 0, latest = '';
  for (const report of ['tff', 'disagg']) {
    const cfgs = config.MARKETS.filter((m) => m.report === report);
    let parsed;
    try {
      const rows = await fetchSocrata((offset) => S.cotUrlByCodes(report, cfgs.map((c) => c.code), since, { datasets, limit: LIMIT, offset }));
      parsed = S.parseCotRows(rows, report);
      log(`  ${report === 'tff' ? 'TFF 金融期貨' : 'Disaggregated 商品'}：${rows.length} 列，${Object.keys(parsed.byCode).length}/${cfgs.length} 個合約代碼`);
    } catch (e) { addNote('cftc', `${report} 報告抓取失敗：${e.message}`); continue; }

    for (const cfg of cfgs) {
      let rows = parsed.byCode[cfg.code], name = parsed.names[cfg.code];
      if (!rows) {                                                   // 代碼查唔到 → 用名稱 LIKE 後備
        try {
          const raw = await fetchSocrata((offset) => S.cotUrlByLike(report, cfg.like, since, { datasets, limit: LIMIT, offset }));
          const p = S.parseCotRows(raw, report), codes = Object.keys(p.byCode);
          if (codes.length === 1) { rows = p.byCode[codes[0]]; name = p.names[codes[0]]; addNote('cftc', `${cfg.zh}：合約代碼 ${cfg.code} 查唔到，改用名稱搵到代碼 ${codes[0]}，請更新 src/config.js`); }
          else if (codes.length > 1) addNote('cftc', `${cfg.zh}：名稱符合多個合約（${codes.join('、')}），已略過`);
        } catch (e) { vlog(`${cfg.id} LIKE 後備失敗：${e.message}`); }
        await pause();
      }
      if (!rows || !rows.length) { addNote('cftc', `${cfg.zh}（${cfg.code}）：CFTC 搵唔到數據`); continue; }
      if (name && !nameMatches(cfg, name)) addNote('cftc', `${cfg.zh}：代碼 ${cfg.code} 嘅市場名係「${name}」，同預期（${cfg.like}）唔同，請核對 config`);
      const sane = S.cotSanity(rows);
      if (!sane.ok) { addNote('cftc', `${cfg.zh}：持倉數字常識檢查失敗（${sane.bad}/${sane.total} 列長短倉大過未平倉），已略過`); continue; }
      const withPx = S.attachPrices(rows, fx[cfg.id], 5);
      if (withPx.missing > rows.length * 0.3) addNote('cftc', `${cfg.zh}：${withPx.missing}/${rows.length} 個報告日冇對應期貨價格`);
      markets.push({ id: cfg.id, label: name || cfg.zh, rows: withPx.rows });
      loaded++;
      const lastD = rows[rows.length - 1].d;
      if (lastD > latest) latest = lastD;
    }
  }
  if (!loaded) throw new Error('冇任何 CFTC 市場載入成功');
  const age = S.util.dayDiff(latest, today);
  if (age > 14) addNote('cftc', `最新持倉報告係 ${latest}，已經 ${age} 日前`);
  log(`  → ${loaded}/${config.MARKETS.length} 個市場，最新報告日 ${latest}`);
  setStatus('cftc', loaded === config.MARKETS.length && !(notes.cftc || []).length ? 'ok' : 'partial', latest,
    `${loaded}/${config.MARKETS.length} 個市場`);
}

/* ===== Yahoo：ETF ===== */
async function stepYahoo() {
  log('· Yahoo Finance：ETF 日線');
  const from = S.util.addDays(today, -Math.ceil(420 * 1.5) - 10);
  let yahooFails = 0, viaStooq = 0;
  for (const a of config.ASSETS) {
    let s = null;
    if (yahooFails < 3) {
      try { s = S.dropIncompleteUS(S.parseYahooChart(await getJson(S.yahooUrl(a.sym, from, today)), a.sym), now); yahooFails = 0; }
      catch (e) { yahooFails++; vlog(`${a.sym} Yahoo 失敗：${e.message}`); if (yahooFails === 3) addNote('yahoo', '連續 3 隻 ETF 喺 Yahoo 失敗，改用 Stooq 後備'); }
    }
    if (!s) {
      try { s = S.dropIncompleteUS(S.parseStooqCsv(await getText(S.stooqUrl(a.sym, from, today)), a.sym), now); viaStooq++; }
      catch (e) { addNote('yahoo', `${a.zh}（${a.sym}）：${e.message}`); await pause(); continue; }
    }
    ['t', 'h', 'l', 'c', 'v', 'adj'].forEach((k) => { s[k] = s[k].slice(-420); });
    etfSeries.push(s);
    await pause();
  }
  if (!etfSeries.length) throw new Error('冇任何 ETF 價格載入成功');
  const latest = etfSeries.reduce((m, s) => (s.t[s.t.length - 1] > m ? s.t[s.t.length - 1] : m), '');
  if (viaStooq) addNote('yahoo', `${viaStooq} 隻 ETF 用咗 Stooq（冇調整派息嘅收市價）`);
  log(`  → ${etfSeries.length}/${config.ASSETS.length} 隻 ETF，最新 ${latest}`);
  setStatus('yahoo', etfSeries.length === config.ASSETS.length && !(notes.yahoo || []).length ? 'ok' : 'partial', latest,
    `${etfSeries.length}/${config.ASSETS.length} 隻 ETF`);
}

/* ===== FRED ===== */
async function stepFred() {
  log('· FRED：貨幣基金、聯儲局資產負債表');
  let ok = 0, latest = '';
  for (const f of config.FRED) {
    try {
      let pts = S.parseFredCsv(await getText(S.fredUrl(f.id, since)), f.id);
      pts = S.scalePoints(S.trimSince(pts, since), f.scale);
      if (!pts.length) { addNote('fred', `${f.zh}（${f.id}）：${since} 之後冇數據，數列可能已停更，已略過`); continue; }
      const chk = S.checkRange(pts, f.expect);
      if (!chk.ok) { addNote('fred', `${f.zh}（${f.id}）：${chk.why}，已略過`); continue; }
      const fresh = S.checkFresh(pts, f.maxAge, today);
      if (!fresh.ok) { addNote('fred', `${f.zh}（${f.id}）：${fresh.why}，已略過`); continue; }
      if (fresh.age > Math.max(14, f.maxAge / 3)) addInfo('fred', `${f.zh}最新一點係 ${fresh.last}（${fresh.age} 日前）`);
      liquidity[f.key] = { zh: f.zh, src: 'FRED ' + f.id, unit: 'USD bn', points: pts };
      ok++;
      const d = pts[pts.length - 1][0];
      if (d > latest) latest = d;
      vlog(`${f.id}：${pts.length} 點，最新 ${d} = ${pts[pts.length - 1][1]} bn`);
    } catch (e) { addNote('fred', `${f.zh}（${f.id}）：${e.message}`); }
    await pause();
  }
  if (!ok) throw new Error('冇任何 FRED 數列載入成功');
  log(`  → ${ok}/${config.FRED.length} 個數列，最新 ${latest}`);
  setStatus('fred', ok === config.FRED.length && !(notes.fred || []).length ? 'ok' : 'partial', latest, `${ok}/${config.FRED.length} 個數列`);
}

/* ===== DefiLlama ===== */
async function stepLlama() {
  log('· DefiLlama：穩定幣總供應');
  let pts = S.parseStablecoins(await getJson(S.stablecoinUrl()));
  pts = S.scalePoints(S.trimSince(pts, since), 1);
  const chk = S.checkRange(pts, config.STABLECOIN.expect);
  if (!chk.ok) throw new Error(chk.why);
  const fresh = S.checkFresh(pts, config.STABLECOIN.maxAge, today);
  if (!fresh.ok) throw new Error(fresh.why);
  liquidity[config.STABLECOIN.key] = { zh: config.STABLECOIN.zh, src: 'DefiLlama', unit: 'USD bn', points: pts };
  const d = pts[pts.length - 1][0];
  log(`  → ${pts.length} 點，最新 ${d} = ${pts[pts.length - 1][1].toFixed(1)} bn`);
  setStatus('defillama', 'ok', d, `${pts.length} 日`);
}

/* ---------------- 主流程 ---------------- */
const STEPS = { cftc: stepCftc, yahoo: stepYahoo, fred: stepFred, defillama: stepLlama };
log(`全球大戶資金流向 · 抓取真實數據（${today}，歷史 ${years} 年，來源：${only.join('、')}）${dry ? ' [dry-run]' : ''}`);
let okCount = 0;
for (const id of ALL) {
  if (!only.includes(id)) continue;
  try { await STEPS[id](); okCount++; }
  catch (e) {
    log(`  ✕ ${config.SOURCES[id].name}：${e.message}`);
    setStatus(id, 'error', null, e.message);
  }
}
if (!okCount) {
  console.error('\n所有指定來源都抓取失敗，冇寫檔（原有快照保持不變）。檢查網絡／防火牆，再用 --verbose 睇詳細。');
  process.exit(1);
}

// 冇抓嘅來源：沿用上一次「真實」快照；冇就標 missing（絕不用示範數據填位）
const LIQ_OF = { fred: config.FRED.map((f) => f.key), defillama: [config.STABLECOIN.key] };
for (const id of ALL) {
  if (only.includes(id)) continue;
  const old = prev && (prev.meta.sources || []).find((s) => s.id === id);
  if (!old) { status[id] = { id, name: config.SOURCES[id].name, status: 'missing', asOf: null, note: '今次冇抓取' }; continue; }
  status[id] = Object.assign({}, old, { note: ('沿用上次快照。' + (old.note || '')).slice(0, 600) });
  if (id === 'cftc') markets.push(...prev.cot.markets);
  if (id === 'yahoo') etfSeries.push(...prev.prices.series);
  (LIQ_OF[id] || []).forEach((k) => { if (prev.liquidity.series[k]) liquidity[k] = prev.liquidity.series[k]; });
}

const snap = S.buildSnapshot({
  generatedAt: new Date(now).toISOString(),
  label: '真實數據（CFTC／Yahoo Finance／FRED／DefiLlama）',
  sources: ALL.map((id) => status[id]),
  markets, series: etfSeries, liquidity
});

/* 用 app 自己嘅分析邏輯做覆蓋率檢查 */
const ctx = E.prepare(snap), h = SG.health(ctx);
log('\n── 檢查（用 app 嘅分析邏輯）──');
log(`持倉截至 ${h.asOf.cot || '—'} · 價格截至 ${h.asOf.prices || '—'} · 場外資金截至 ${h.asOf.liquidity || '—'}`);
log(`可用期貨市場 ${h.coverage.marketsUsable}/${h.coverage.marketsTotal} · ETF ${h.coverage.assetsOk}/${h.coverage.assetsTotal} · 場外資金數列 ${h.coverage.liquidity}`);
const warns = h.issues.filter((i) => i.level === 'warn');
warns.slice(0, 25).forEach((i) => log('  ⚠ ' + i.text));
if (warns.length > 25) log(`  …另外 ${warns.length - 25} 項警告`);
const bf = ctx.bucketFlows('lev', 4).filter((b) => b.covered).sort((a, b) => b.flow - a.flow);
if (bf.length) {
  log('過去 4 週對沖基金淨變動（名義）：' + bf.map((b) => `${config.BUCKETS[b.bucket].zh} ${E.fmtUSD(b.flow, 'B', { plus: true })}`).join('、'));
}

if (ctx.rollNotes.length) {
  const n = ctx.rollNotes[0];
  log(`轉倉週：${ctx.rollNotes.map((x) => x.id).join('、')} 最新一份報告（${n.d}）係季度轉倉週，暫時唔計，以 ${n.usedDate} 為準（下一週會併入）。`);
}

if (dry) { log('\n[dry-run] 冇寫檔。'); process.exit(0); }
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'live.json'), JSON.stringify(snap));
writeFileSync(join(outDir, 'live.js'), 'window.MF_LIVE = ' + JSON.stringify(snap) + ';\n');
log(`\n已寫入 ${join(outDir, 'live.js')}。用瀏覽器開 index.html 就睇到（頁面會優先用真實數據）。`);
const failed = ALL.filter((id) => only.includes(id) && status[id].status === 'error');
if (failed.length) { log(`注意：${failed.join('、')} 失敗，介面對應部分會顯示「冇數據」。`); }
