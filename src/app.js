/*
 * 全球大戶資金流向 — 介面
 * 6 個分頁：總覽 / 大戶持倉 / 全球熱力圖 / 端倪 / 場外資金 / 方法
 * 所有外部文字（市場名、來源名）都用 textContent 放入 DOM。
 */
(function () {
  'use strict';
  const MF = window.MF, config = MF.config, E = MF.engine, SG = MF.signals, C = MF.charts;
  const el = C.el;

  /* ================= 狀態 ================= */
  const PREF_KEY = 'mf.prefs.v1';
  const TABS = [['overview', '總覽'], ['positioning', '大戶持倉'], ['heatmap', '全球熱力圖'],
                ['signals', '端倪'], ['liquidity', '場外資金'], ['method', '方法']];
  const state = Object.assign({ group: 'lev', weeks: 4, unit: 'B', theme: 'auto', rates: false,
    tab: 'overview', sigKind: 'all', sort: { key: null, dir: -1 } }, loadPrefs());
  const openRows = {};            // 大戶持倉：展開咗嘅市場
  const cardView = {};            // 每張卡係「圖」定「表」
  let pending = [];

  function loadPrefs() { try { return JSON.parse(localStorage.getItem(PREF_KEY)) || {}; } catch (e) { return {}; } }
  function savePrefs() {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({ group: state.group, weeks: state.weeks, unit: state.unit, theme: state.theme, rates: state.rates }));
    } catch (e) { /* 私隱模式等情況，唔儲存都得 */ }
  }
  if (!config.GROUPS[state.group]) state.group = 'lev';
  if (!config.WINDOWS.some((w) => w.weeks === state.weeks)) state.weeks = 4;

  const snap = window.MF_LIVE || window.MF_SNAPSHOT;   // 真實數據（data/live.js）優先，冇就用示範數據
  const view = document.getElementById('view');
  if (!snap) {
    view.appendChild(el('div', { class: 'card empty' }, '搵唔到數據檔（data/live.js 或 data/snapshot.js）。請執行 npm run demo 或 npm run fetch。'));
    return;
  }
  const ctx = E.prepare(snap);
  const health = SG.health(ctx);

  /* ================= 格式化 ================= */
  const unitMode = () => (state.unit === 'yi' ? 'yi' : 'B');
  const fmt = (v, plus) => E.fmtUSD(v, unitMode(), { plus: !!plus });
  const nameOf = (id) => (id === '__new' ? '新增資金' : id === '__exit' ? '離場／現金' : config.BUCKETS[id].zh);
  const G = () => config.GROUPS[state.group];
  const sigma = (z) => (z >= 0 ? '+' : '−') + Math.abs(z).toFixed(1) + 'σ';
  const num0 = (x) => Math.round(x).toLocaleString('en-US');

  /* ================= 通用組件 ================= */
  function card(o) {
    const root = el('section', { class: 'card ' + (o.cls || ''), id: o.id ? 'card-' + o.id : null });
    const body = el('div', { class: 'card-body' });
    const curView = () => cardView[o.id] || 'chart';
    let seg = null;
    function draw() {
      body.textContent = '';
      const w = Math.floor(body.clientWidth || 320);
      if (curView() === 'table' && o.table) body.appendChild(o.table());
      else body.appendChild(o.chart(w));
    }
    function syncSeg() {
      if (!seg) return;
      Array.from(seg.children).forEach((b) => {
        const on = b.dataset.v === curView();
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      });
    }
    if (o.table) {
      seg = el('div', { class: 'seg', role: 'group', 'aria-label': '顯示方式' },
        ['chart', 'table'].map((v) => el('button', { type: 'button', class: 'seg-btn', 'data-v': v,
          onclick: () => { cardView[o.id] = v; syncSeg(); draw(); } }, v === 'chart' ? '圖' : '表')));
    }
    root.appendChild(el('header', { class: 'card-head' },
      el('div', null, el('h2', { class: 'card-title', text: o.title }), o.sub ? el('p', { class: 'card-sub', text: o.sub }) : null),
      seg));
    root.appendChild(body);
    if (o.foot) root.appendChild(el('footer', { class: 'card-foot' }, o.foot));
    syncSeg();
    pending.push(draw);
    return root;
  }

  function table(headers, rows, o) {
    o = o || {};
    const t = el('table', { class: 'tbl ' + (o.cls || '') });
    if (o.caption) t.appendChild(el('caption', { class: 'sr', text: o.caption }));
    t.appendChild(el('thead', null, el('tr', null, headers.map((h) =>
      el('th', { scope: 'col', class: (h.num ? 'num ' : '') + (h.cls || ''), 'aria-sort': h.sort || null }, h.node || h.label)))));
    const tb = el('tbody');
    rows.forEach((r) => tb.appendChild(r));
    t.appendChild(tb);
    return el('div', { class: 'tbl-wrap' }, t);
  }
  const td = (content, cls) => el('td', { class: cls || null }, content);
  const empty = (msg) => el('div', { class: 'empty', text: msg });
  const swatch = (kind) => el('i', { class: 'sw ' + kind, 'aria-hidden': 'true' });

  function chip(text, cls, title) { return el('span', { class: 'chip ' + (cls || ''), title: title || null, text }); }
  function dirGlyph(dir) { return dir === 'in' ? '▲' : dir === 'out' ? '▼' : dir === 'flow' ? '⇄' : '◆'; }
  function dirWord(dir) { return dir === 'in' ? '流入／增持' : dir === 'out' ? '流出／減持' : dir === 'flow' ? '轉向' : '背景'; }
  const SEV = { 3: ['●●●', '重要'], 2: ['●●○', '留意'], 1: ['●○○', '提示'] };

  /* ================= 訊號卡 ================= */
  function signalItem(s) {
    const sv = SEV[s.sev];
    return el('article', { class: 'sig sev' + s.sev + ' dir-' + s.dir },
      el('div', { class: 'sig-head' },
        el('span', { class: 'sev', 'aria-label': '重要性：' + sv[1] }, el('span', { class: 'dots', 'aria-hidden': 'true', text: sv[0] }), ' ' + sv[1]),
        el('span', { class: 'kind', text: SG.KINDS[s.kind] }),
        el('span', { class: 'dir', 'aria-label': dirWord(s.dir) }, el('span', { 'aria-hidden': 'true', text: dirGlyph(s.dir) }), ' ' + dirWord(s.dir))),
      el('h3', { class: 'sig-title', text: s.title }),
      el('p', { class: 'sig-detail', text: s.detail }),
      s.evidence && s.evidence.length
        ? el('ul', { class: 'ev' }, s.evidence.map((e) => el('li', null, el('span', { class: 'ev-k', text: e.k }), el('b', { class: 'ev-v', text: e.v }))))
        : null,
      s.caveat ? el('p', { class: 'caveat', text: '留意：' + s.caveat }) : null);
  }

  /* ================= 衍生數據 ================= */
  function derive() {
    const ex = state.rates ? [] : ['us_rates'];
    const bf = ctx.bucketFlows(state.group, state.weeks);
    return {
      bf,
      alloc: ctx.allocate(bf.map((b) => ({ bucket: b.bucket, flow: b.flow })), { exclude: ex }),
      rows: ctx.marketRows(state.group, state.weeks),
      sig: SG.build(ctx, { group: state.group, weeks: state.weeks, fmt, includeRates: state.rates })
    };
  }

  /* ---- 轉倉週：最新一份報告係季度轉倉週就暫時唔計（見 config.ROLL），要話畀用家知 ---- */
  let rawCtx = null;
  const rawModel = () => rawCtx || (rawCtx = E.prepare(snap, { roll: false }));    // 「若照計」嘅對照數字用
  const shortName = (zh) => zh.replace(/ E-mini$/, '');

  /** n：{ id, zh, d, jump, usedDate }（一隻市場最新一份被剔走嘅轉倉週） */
  function rollText(n) {
    const rd = ctx.rollDates[n.d] || {}, R = config.ROLL;
    const own = n.jump != null && n.jump >= R.jump;
    let why;
    if (own) why = `${shortName(n.zh)}未平倉量單週 ${E.fmtPct(n.jump, 1, true)}`;
    else if (rd.top) why = `美股指數期貨同日到期，${shortName(config.marketById[rd.top].zh)}未平倉量單週 ${E.fmtPct(rd.jump, 1, true)}` +
      (n.jump != null ? `（${shortName(n.zh)}自己升 ${E.fmtPct(n.jump, 1, true)}）` : '');
    return `${n.d} 係季度轉倉週：新舊合約重疊${why ? '（' + why + '）' : ''}，大戶淨倉會失真，下一週常回吐一部分。所以呢份報告暫時唔計，以 ${n.usedDate} 為準。`;
  }

  function rollNote(d) {
    const notes = ctx.rollNotes;
    if (!notes.length) return null;
    const n0 = notes[0];
    const raw = rawModel().bucketFlows(state.group, state.weeks);
    const diffs = [];
    notes.map((n) => n.bucket).filter((b, i, a) => a.indexOf(b) === i).forEach((id) => {
      const a = d.bf.find((x) => x.bucket === id), r = raw.find((x) => x.bucket === id);
      if (a && r && a.covered && r.covered && Math.abs(a.flow - r.flow) >= 0.5e9)
        diffs.push(`${nameOf(id)} ${fmt(a.flow, true)}（若照計 ${fmt(r.flow, true)}）`);
    });
    return el('p', { class: 'hero-roll' }, chip('轉倉週', 'warn'),
      '美股指數期貨（', notes.map((n) => shortName(n.zh)).join('、'), '）', rollText(n0),
      diffs.length ? ` 對「過去 ${state.weeks} 週」嘅影響：${diffs.join('；')}。` : '');
  }

  /** 一個資產類別嘅 tooltip 內容（Sankey 節點同條形圖共用） */
  function bucketTip(d, id, extra) {
    const b = d.bf.find((x) => x.bucket === id);
    if (!b) return { title: nameOf(id), rows: [] };
    const rows = [{ k: '實測淨變動', v: fmt(b.flow, true) }];
    b.markets.forEach((m) => rows.push({ k: m.zh, v: fmt(m.flow, true), strong: false }));
    if (b.z) rows.push({ k: '相對歷史（' + state.weeks + ' 週窗口）', v: sigma(b.z.z), strong: false });
    const notes = [];
    if (b.skipped.length) notes.push('未計入：' + b.skipped.map((s) => s.zh + '（' + s.why + '）').join('、'));
    if (config.BUCKETS[id].caution && !state.rates) notes.push('呢類持倉多數係「' + config.BUCKETS[id].caution + '」，預設唔納入配對。');
    const rp = b.markets.find((m) => m.roll);
    if (rp) notes.push(rp.roll.d + ' 係季度轉倉週，暫時唔計，呢類以 ' + rp.roll.usedDate + ' 為準。');
    if (extra) notes.push(extra);
    return { title: config.BUCKETS[id].zh + ' · ' + G().short, rows, note: notes.join(' ') || null };
  }

  /* ================= 總覽 ================= */
  function hero(d) {
    const cov = d.bf.filter((b) => b.covered && (state.rates || b.bucket !== 'us_rates'));
    const sellers = cov.filter((b) => b.flow < 0).sort((a, b) => a.flow - b.flow);
    const buyers = cov.filter((b) => b.flow > 0).sort((a, b) => b.flow - a.flow);
    const root = el('section', { class: 'card hero' });
    root.appendChild(el('div', { class: 'hero-kicker' },
      `過去 ${state.weeks} 週 · ${G().zh} · 期貨名義持倉變動`,
      health.demo ? el('span', { class: 'tag demo', text: '示範數據' }) : null));
    if (!cov.length) {
      root.appendChild(el('p', { class: 'hero-empty', text: '未有足夠嘅 CFTC 持倉數據，請先載入數據（npm run fetch）。' }));
      return root;
    }
    const s = sellers[0], b = buyers[0];
    if (s && b) {
      const al = d.alloc;
      const top = al.links.slice().sort((x, y) => y.value - x.value)[0];     // 圖入面最粗嗰條帶（可以係灰色差額節點）
      const from = top ? top.from : s.bucket, to = top ? top.to : b.bucket;
      const sw = (id, kind) => swatch(id === '__new' || id === '__exit' ? 'mid' : kind);
      root.appendChild(el('div', { class: 'hero-row' },
        el('div', { class: 'hero-pair' },
          el('span', { class: 'pn' }, sw(from, 'out'), nameOf(from)),
          el('span', { class: 'arrow', 'aria-label': '轉向', text: '→' }),
          el('span', { class: 'pn' }, sw(to, 'in'), nameOf(to))),
        el('div', { class: 'hero-figure' },
          el('span', { class: 'num', text: top ? fmt(top.value) : '—' }),
          el('span', { class: 'tag est', title: '按比例分配推算，唔係實測', text: '推算' }))));
      root.appendChild(el('div', { class: 'hero-facts' },
        el('div', { class: 'fact' }, swatch('out'), '減持最多 ', el('b', { text: nameOf(s.bucket) }), ' ',
          el('span', { class: 'fv', text: fmt(s.flow, true) }), el('span', { class: 'tag meas', text: '實測' })),
        el('div', { class: 'fact' }, swatch('in'), '增持最多 ', el('b', { text: nameOf(b.bucket) }), ' ',
          el('span', { class: 'fv', text: fmt(b.flow, true) }), el('span', { class: 'tag meas', text: '實測' }))));
      const big = Math.max(al.out, al.inn), small = Math.min(al.out, al.inn);
      if (small > 0 && big / small >= 1.5) {
        const up = al.inn > al.out;
        root.appendChild(el('p', { class: 'hero-note', text:
          `增持總額 ${fmt(al.inn)} ${up ? '遠多過' : '遠少過'} 減持總額 ${fmt(al.out)}，差額 ${fmt(big - small)} 以灰色「${up ? '新增資金' : '離場／現金'}」顯示` +
          `（${up ? '來源唔屬於已追蹤嘅資產類別，例如新增槓桿、現金或其他市場' : '去向唔屬於已追蹤嘅資產類別，例如現金或其他市場'}）` +
          (top && (top.from === '__new' || top.to === '__exit') ? '，所以最粗嗰條帶係灰色節點。' : '。') }));
      }
    } else {
      const only = s || b;
      root.appendChild(el('p', { class: 'hero-empty' },
        `呢個時間窗只見單邊變動：${nameOf(only.bucket)} ${fmt(only.flow, true)}。拉長時間窗睇下有冇轉倉。`));
    }
    const rn = rollNote(d);
    if (rn) root.appendChild(rn);
    root.appendChild(el('p', { class: 'hero-note' },
      '「轉向」金額係按比例推算；兩邊各自嘅淨增持／減持先係實測。期貨名義金額唔等於現金，亦包含對沖。'));
    return root;
  }

  function sankeyTableView(d) {
    const al = d.alloc;
    const nodeRows = [];
    const add = (n, side) => {
      const real = !n.pseudo, b = real ? d.bf.find((x) => x.bucket === n.id) : null;
      nodeRows.push(el('tr', null,
        td(side === 'L' ? '減持（流出）' : '增持（流入）'),
        td(nameOf(n.id)),
        td(real ? fmt(side === 'L' ? -n.value : n.value, true) : fmt(n.value), 'num'),
        td(real ? (b.markets.map((m) => m.zh + ' ' + fmt(m.flow, true)).join('、') || '—') : '兩邊總額差額（推算補位）', 'small')));
    };
    al.sellers.forEach((n) => add(n, 'L'));
    al.buyers.forEach((n) => add(n, 'R'));
    const linkRows = al.links.slice().sort((a, b) => b.value - a.value).slice(0, 12).map((l) => el('tr', null,
      td(nameOf(l.from)), td(nameOf(l.to)), td(fmt(l.value), 'num'), td((l.value / al.total * 100).toFixed(1) + '%', 'num')));
    return el('div', null,
      table([{ label: '方向' }, { label: '資產類別' }, { label: '實測淨變動', num: true }, { label: '旗下市場' }], nodeRows, { caption: '各資產類別實測淨變動' }),
      el('h3', { class: 'sub-h', text: '推算配對（最大 12 項）' }),
      table([{ label: '由' }, { label: '至' }, { label: '推算金額', num: true }, { label: '佔總轉向', num: true }], linkRows, { caption: '推算配對' }));
  }

  function sankeyCard(d) {
    return card({
      id: 'sankey', title: '大戶資金轉向圖',
      sub: `${G().zh} · 過去 ${state.weeks} 週 · 節點係實測，帶狀配對係推算`,
      chart: (w) => {
        const al = d.alloc;
        if (!al.links.length) return empty('呢個時間窗冇可以配對嘅持倉變動。試下拉長時間窗，或者揀返「對沖基金／CTA」。');
        const mk = (n, side) => ({ id: n.id, label: nameOf(n.id), value: n.value, pseudo: !!n.pseudo, signed: n.pseudo ? null : (side === 'L' ? -n.value : n.value) });
        return C.sankey({
          width: w, sellers: al.sellers.map((n) => mk(n, 'L')), buyers: al.buyers.map((n) => mk(n, 'R')),
          links: al.links, total: al.total, fmt, nameOf, demo: health.demo,
          aria: `大戶資金轉向圖：過去 ${state.weeks} 週，${G().zh}`,
          nodeTip: (n) => (n.pseudo
            ? { title: n.label, rows: [{ k: n.id === '__new' ? '增持總額 − 減持總額' : '減持總額 − 增持總額', v: fmt(n.value) }],
                note: '灰色節點係兩邊總額嘅差額，唔屬於已追蹤嘅資產類別（例如新增槓桿、離場或現金）。' }
            : bucketTip(d, n.id))
        });
      },
      table: () => sankeyTableView(d),
      foot: el('div', { class: 'legend' },
        el('span', null, swatch('out'), '橙：減持（資金流出）'), el('span', null, swatch('in'), '藍：增持（資金流入）'),
        el('span', null, swatch('mid'), '灰：兩邊總額差額'))
    });
  }

  function barRowsFor(d) {
    const rows = [];
    d.bf.forEach((b) => {
      const id = b.bucket, base = { id, label: nameOf(id) };
      if (!b.covered) {
        rows.push(Object.assign(base, { muted: true, mutedText: '冇呢類數據', value: NaN, tip: bucketTip(d, id) }));
      } else if (id === 'us_rates' && !state.rates) {
        rows.push(Object.assign(base, { muted: true, mutedText: `未納入配對 ${fmt(b.flow, true)}`, value: NaN, tip: bucketTip(d, id) }));
      } else rows.push(Object.assign(base, { value: b.flow, tip: bucketTip(d, id) }));
    });
    const live = rows.filter((r) => !r.muted).sort((a, b) => b.value - a.value);
    return live.concat(rows.filter((r) => r.muted));
  }

  function barsCard(d) {
    return card({
      id: 'bars', title: '實測淨變動', sub: `各資產類別 · ${G().short} · 過去 ${state.weeks} 週`,
      chart: (w) => {
        const rows = barRowsFor(d);
        if (!rows.some((r) => !r.muted)) return empty('未有持倉數據。');
        return C.divBars({ width: w, rows, fmt, demo: health.demo, aria: '各資產類別實測淨變動' });
      },
      table: () => {
        const rows = barRowsFor(d).map((r) => {
          const b = d.bf.find((x) => x.bucket === r.id);
          return el('tr', null, td(r.label), td(r.muted ? r.mutedText : fmt(r.value, true), 'num'),
            td(b && b.z ? sigma(b.z.z) : '—', 'num'), td(b ? b.markets.map((m) => m.zh).join('、') || '—' : '—', 'small'));
        });
        return table([{ label: '資產類別' }, { label: '淨變動', num: true }, { label: '相對歷史', num: true }, { label: '旗下市場' }], rows);
      },
      foot: el('p', { class: 'foot-note', text: '淨變動 = 期貨淨持倉每週變動 × 合約價值 × 當週價格 之總和（名義金額）。價格升跌唔計入。' })
    });
  }

  function liqTile(key, label) {
    const L = ctx.liquidity()[key];
    if (!L || !L.stat) return null;
    const s = L.stat, B9 = 1e9, up = s.d4w != null && s.d4w >= 0;
    return el('div', { class: 'tile' },
      el('div', { class: 'tile-label', text: label || L.zh }),
      el('div', { class: 'tile-value', text: fmt(s.last * B9) }),
      el('div', { class: 'tile-delta' }, s.d4w == null ? '—' : [
        el('span', { 'aria-hidden': 'true', text: up ? '▲ ' : '▼ ' }), `4 週 ${fmt(s.d4w * B9, true)}`]),
      el('div', { class: 'tile-spark' }, C.spark(s.spark, { w: 120, h: 28 })),
      el('div', { class: 'tile-foot', text: `近 5 年第 ${Math.round(s.pct5y)} 百分位 · ${s.date}` }));
  }

  function liquidityTiles() {
    const tiles = [['mmf_retail', '零售貨幣基金'], ['net_liq', '淨流動性'], ['stable', '穩定幣供應']]
      .map((t) => liqTile(t[0], t[1])).filter(Boolean);
    return card({
      id: 'liqtiles', title: '場外資金', sub: '市場上嘅「彈藥」同流動性（實測）',
      chart: () => (tiles.length ? el('div', { class: 'tiles' }, tiles) : empty('未有場外資金數據（FRED／DefiLlama）。')),
      foot: el('a', { class: 'more', href: '#liquidity' }, '睇全部場外資金 →')
    });
  }

  function signalsPreview(d) {
    return card({
      id: 'sigprev', title: '最新端倪', sub: '規則自動偵測「發生咗咩事」，唔係預測',
      chart: () => (d.sig.length ? el('div', { class: 'siglist' }, d.sig.slice(0, 4).map(signalItem)) : empty('呢個設定下未有明顯訊號。')),
      foot: el('a', { class: 'more', href: '#signals' }, `睇全部 ${d.sig.length} 項端倪 →`)
    });
  }

  function viewOverview(d) {
    return el('div', { class: 'stack' }, hero(d),
      el('div', { class: 'grid-2' }, sankeyCard(d), barsCard(d)),
      el('div', { class: 'grid-2b' }, signalsPreview(d), liquidityTiles()));
  }

  /* ================= 大戶持倉 ================= */
  function pctTrack(p) {
    if (p == null) return el('span', { class: 'muted', text: '—' });
    return el('span', { class: 'ptrack', title: `近 3 年第 ${Math.round(p)} 百分位` },
      el('span', { class: 'zone lo' }), el('span', { class: 'zone hi' }),
      el('i', { class: 'dot', style: { left: p + '%' } }),
      el('b', { class: 'pv', text: Math.round(p) }));
  }

  function positioningDetail(r) {
    const ser = ctx.series(r.id, state.group).slice(-156);
    const box = el('div', { class: 'detail-grid' });
    const mk = (title, fn) => el('div', { class: 'detail-chart' }, el('h4', { text: title }), el('div', { class: 'dc', 'data-fn': '1' }));
    const c1 = mk('淨持倉佔未平倉合約（近 3 年）');
    const c2 = mk('期貨價格（近 3 年）');
    box.appendChild(c1); box.appendChild(c2);
    const facts = el('ul', { class: 'facts' },
      el('li', null, '最新報告日 ', el('b', { text: r.date })),
      r.rollPending ? el('li', { class: 'warn' }, '⚠ ', rollText(r.rollPending)) : null,
      el('li', null, '長倉 ', el('b', { text: num0(r.long) }), ' 張 · 短倉 ', el('b', { text: num0(r.short) }), ' 張'),
      el('li', null, '淨持倉 ', el('b', { text: num0(r.net) + ' 張' }), ' · 未平倉合約 ', el('b', { text: num0(r.oi) })),
      r.caution ? el('li', { class: 'warn' }, '⚠ ', config.BUCKETS[r.bucket].zh, '期貨持倉多數係「', r.caution, '」（同時持有現貨嘅對沖／套利），唔代表方向性睇法。') : null);
    pending.push(() => {
      const w1 = c1.querySelector('.dc').clientWidth || 300;
      c1.querySelector('.dc').appendChild(C.lineChart({
        width: w1, height: 170, dates: ser.map((x) => x.d), zero: true, demo: health.demo,
        series: [{ name: '淨持倉／未平倉', ys: ser.map((x) => (x.netPct == null ? null : x.netPct * 100)), area: 'diverge' }],
        fmtY: (v) => v.toFixed(0) + '%', fmtTip: (v) => v.toFixed(1) + '%', aria: r.zh + ' 淨持倉走勢'
      }));
      c2.querySelector('.dc').appendChild(C.lineChart({
        width: c2.querySelector('.dc').clientWidth || 300, height: 170, dates: ser.map((x) => x.d), demo: health.demo,
        series: [{ name: '價格', ys: ser.map((x) => x.px), area: 'wash' }],
        fmtY: (v) => (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : String(+v.toPrecision(4))),
        aria: r.zh + ' 價格走勢'
      }));
    });
    return el('div', null, box, facts);
  }

  function viewPositioning(d) {
    const wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', { class: 'card intro' },
      el('p', null, '每行係一個 CFTC 期貨市場（', G().zh, '）。「變動」係時間窗內逐週「Δ張數 × 價格」加總，唔計價格升跌。',
        '點擊一行睇歷史走勢。百分位係同近 3 年比較（≥90 偏多、≤10 偏空）。',
        ctx.rollNotes.length ? '標咗「轉倉週」嘅市場，最新一份報告係季度轉倉週，暫時唔計，數字以上一份報告為準。' : '')));
    const cols = [['flow1', '1週'], ['flow4', '4週'], ['flow13', '13週'], ['flow26', '26週']];
    const maxes = {};
    cols.forEach(([k]) => {
      const vals = d.rows.filter((r) => r.ok && r.usable && r.bucket !== 'us_rates' && r[k] != null).map((r) => Math.abs(r[k])).sort((a, b) => a - b);
      maxes[k] = vals.length ? vals[Math.floor(vals.length * 0.9)] || vals[vals.length - 1] : 1;
    });
    const kinds = ['股票', '債券', '商品', '貨幣', '加密'];
    const trs = [];
    kinds.forEach((kind) => {
      const rs = d.rows.filter((r) => config.BUCKETS[r.bucket].kind === kind);
      if (!rs.length) return;
      trs.push(el('tr', { class: 'grp' }, el('th', { colspan: 9, scope: 'colgroup', text: kind })));
      rs.forEach((r) => {
        const tr = el('tr', { class: 'mrow' + (r.ok && r.usable ? '' : ' off'), tabindex: r.ok ? 0 : null, 'aria-expanded': r.ok ? String(!!openRows[r.id]) : null });
        const name = el('div', { class: 'mname' }, el('span', { text: r.zh }),
          r.caution ? chip(r.caution, 'warn', '呢類持倉多數係對沖／套利，唔代表方向性睇法') : null,
          r.rollPending ? chip('轉倉週', 'warn', rollText(r.rollPending)) : null,
          r.ok && r.usable === false ? chip('已排除：' + r.why, 'off') : null,
          !r.ok ? chip(r.why, 'off') : null,
          r.ok && r.usable ? el('span', { class: 'net-m', text: '淨持倉 ' + fmt(r.notional, true) }) : null);   // 手機先顯示（取代「淨持倉」欄）
        tr.appendChild(td(name, 'c-name'));
        if (!r.ok) { tr.appendChild(el('td', { colspan: 8, class: 'muted', text: '冇數據' })); trs.push(tr); return; }
        tr.appendChild(td(r.usable ? fmt(r.notional, true) : '—', 'num c-not'));
        cols.forEach(([k, lab]) => {
          const v = r[k], bg = (v != null && r.bucket !== 'us_rates') ? C.divColor(v, maxes[k]) : null;
          const cell = td(v == null ? '—' : fmt(v, true), 'num hm c-' + k + (state.weeks === +lab.replace('週', '') ? ' sel' : ''));
          if (bg) { cell.style.background = bg; cell.style.color = C.inkOn(bg); }
          tr.appendChild(cell);
        });
        tr.appendChild(td(E.fmtPct(r.netPct, 1), 'num c-oi'));
        tr.appendChild(td(pctTrack(r.pct), 'c-pct'));
        const st = [];
        if (r.pct != null && r.net > 0 && r.pct >= 90) st.push(chip('擠迫多', 'in'));
        if (r.pct != null && r.net < 0 && r.pct <= 10) st.push(chip('擠迫空', 'out'));
        if (r.flip) st.push(chip('多空轉換', 'flip'));
        tr.appendChild(td(st.length ? st : el('span', { class: 'muted', text: '—' }), 'c-st'));
        trs.push(tr);
        const toggle = () => {
          openRows[r.id] = !openRows[r.id];
          tr.setAttribute('aria-expanded', String(!!openRows[r.id]));
          const nxt = tr.nextElementSibling;
          if (openRows[r.id]) {
            const dt = el('tr', { class: 'detail' }, el('td', { colspan: 9 }, positioningDetail(r)));
            tr.after(dt);
            const run = pending.slice(); pending = []; run.forEach((f) => f());
          } else if (nxt && nxt.classList.contains('detail')) nxt.remove();
        };
        tr.addEventListener('click', toggle);
        tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        if (openRows[r.id]) trs.push(el('tr', { class: 'detail' }, el('td', { colspan: 9 }, positioningDetail(r))));
      });
    });
    const head = [{ label: '市場' }, { label: '淨持倉（名義）', num: true, cls: 'c-not' }]
      .concat(cols.map(([k, lab]) => ({ label: lab, num: true, cls: 'c-' + k })))
      .concat([{ label: '佔未平倉', num: true, cls: 'c-oi' }, { label: '3年百分位', cls: 'c-pct' }, { label: '狀態', cls: 'c-st' }]);
    wrap.appendChild(el('section', { class: 'card flush' }, table(head, trs, { cls: 'pos', caption: '各 CFTC 期貨市場大戶持倉' })));
    wrap.appendChild(el('div', { class: 'legend card-pad' },
      el('span', null, swatch('in'), '藍：增持／偏多'), el('span', null, swatch('out'), '橙：減持／偏空'),
      el('span', { class: 'muted', text: '格色深淺 = 該欄內相對大細（5 級）。美債唔著色，因為持倉多數係基差交易。' })));
    pending.push(() => {});
    return wrap;
  }

  /* ================= 全球熱力圖 ================= */
  const isQuiet = (a) => !!(config.assetBySym[a.sym] && config.assetBySym[a.sym].quiet);   // 現金類 ETF（BIL、SHY）價格幾乎唔郁，資金壓力冇意義
  const HM = [
    { key: 'w1', label: '1週', get: (a) => a.ret.w1, fmtv: (v) => E.fmtPct(v, 1, true), scale: 'ret' },
    { key: 'm1', label: '1個月', get: (a) => a.ret.m1, fmtv: (v) => E.fmtPct(v, 1, true), scale: 'ret' },
    { key: 'm3', label: '3個月', get: (a) => a.ret.m3, fmtv: (v) => E.fmtPct(v, 1, true), scale: 'ret' },
    { key: 'ytd', label: '今年', get: (a) => a.ret.ytd, fmtv: (v) => E.fmtPct(v, 1, true), scale: 'ret' },
    { key: 'turn', label: '成交額÷60日均', get: (a) => a.turnRatio, fmtv: (v) => v.toFixed(2) + '×', scale: 'turn' },
    { key: 'cmf', label: '資金壓力', get: (a) => (isQuiet(a) ? null : a.cmf), fmtv: (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2), scale: 'cmf' },
    { key: 'dd', label: '距52週高', get: (a) => a.dd52, fmtv: (v) => E.fmtPct(v, 1, true), scale: 'none' }
  ];

  function viewHeatmap() {
    const assets = ctx.assetStats();
    const ok = assets.filter((a) => a.ok);
    const wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', { class: 'card intro' }, el('p', null,
      '用 ETF 做全球各資產嘅代理。「成交額」係實測（收市價 × 成交股數）；「資金壓力」係 Chaikin Money Flow（20 日），由價量估算，',
      el('b', { text: '唔係真實申購／贖回' }), '。點擊欄名排序。')));
    if (!ok.length) { wrap.appendChild(empty('未有 ETF 價格數據（Yahoo Finance）。')); return wrap; }
    const scaleMax = {};
    HM.forEach((c) => {
      const vals = ok.map((a) => c.get(a)).filter((v) => v != null && isFinite(v)).map((v) => (c.scale === 'turn' ? Math.abs(Math.log2(v)) : Math.abs(v))).sort((a, b) => a - b);
      scaleMax[c.key] = c.scale === 'turn' ? 1 : c.scale === 'cmf' ? 0.4 : (vals.length ? vals[Math.floor(vals.length * 0.9)] || vals[vals.length - 1] : 1);
    });
    const cellBg = (c, v) => {
      if (v == null || !isFinite(v) || c.scale === 'none') return null;
      return C.divColor(c.scale === 'turn' ? Math.log2(v) : v, scaleMax[c.key]);
    };
    const sorted = state.sort.key ? ok.slice().sort((a, b) => {
      const c = HM.find((x) => x.key === state.sort.key), va = c.get(a), vb = c.get(b);
      return ((vb == null ? -Infinity : vb) - (va == null ? -Infinity : va)) * (state.sort.dir === -1 ? 1 : -1);
    }) : null;
    const trs = [];
    const rowFor = (a, showCls) => {
      const tr = el('tr', null, td(el('div', { class: 'mname' }, el('span', { text: a.zh }), el('span', { class: 'sym', text: a.sym }), showCls ? chip(a.cls, 'off') : null), 'c-name'));
      HM.forEach((c) => {
        const v = c.get(a), cell = td(v == null || !isFinite(v) ? '—' : c.fmtv(v), 'num hm c-' + c.key);
        const bg = cellBg(c, v);
        if (bg) { cell.style.background = bg; cell.style.color = C.inkOn(bg); }
        if (v != null && isFinite(v)) C.attachTip(cell, () => ({ title: a.zh + ' · ' + c.label, rows: [{ k: c.label, v: c.fmtv(v) }, { k: '20日均成交額', v: fmt(a.dv20), strong: false }], note: c.key === 'cmf' ? '價量估算，唔係真實申購／贖回。' : null }));
        tr.appendChild(cell);
      });
      tr.appendChild(td(C.spark(a.spark, { w: 84, h: 22 }), 'c-spark'));
      tr.appendChild(td(fmt(a.dv20), 'num c-dv'));
      return tr;
    };
    if (sorted) sorted.forEach((a) => trs.push(rowFor(a, true)));
    else config.ASSET_CLASSES.forEach((cls) => {
      const rs = ok.filter((a) => a.cls === cls);
      if (!rs.length) return;
      trs.push(el('tr', { class: 'grp' }, el('th', { colspan: HM.length + 3, scope: 'colgroup', text: cls })));
      rs.forEach((a) => trs.push(rowFor(a, false)));
    });
    const head = [{ label: '資產' }].concat(HM.map((c) => ({
      cls: 'c-' + c.key, num: true, sort: state.sort.key === c.key ? (state.sort.dir === -1 ? 'descending' : 'ascending') : null,
      node: el('button', { type: 'button', class: 'th-btn', onclick: () => {
        state.sort = state.sort.key === c.key ? (state.sort.dir === -1 ? { key: c.key, dir: 1 } : { key: null, dir: -1 }) : { key: c.key, dir: -1 };
        render();
      } }, c.label, state.sort.key === c.key ? (state.sort.dir === -1 ? ' ↓' : ' ↑') : '')
    }))).concat([{ label: '近60日', cls: 'c-spark' }, { label: '20日均成交額', num: true, cls: 'c-dv' }]);
    wrap.appendChild(el('section', { class: 'card flush' }, table(head, trs, { cls: 'hm-tbl', caption: '全球資產價量熱力圖' })));
    const miss = assets.filter((a) => !a.ok);
    wrap.appendChild(el('div', { class: 'legend card-pad' },
      el('span', null, swatch('in'), '藍：上升／高於平均／資金壓力偏強'), el('span', null, swatch('out'), '橙：下跌／低於平均／資金壓力偏弱'),
      miss.length ? el('span', { class: 'muted', text: `冇數據：${miss.map((a) => a.zh).join('、')}` }) : null));
    return wrap;
  }

  /* ================= 端倪 ================= */
  function viewSignals(d) {
    const wrap = el('div', { class: 'stack' });
    const counts = {};
    d.sig.forEach((s) => { counts[s.kind] = (counts[s.kind] || 0) + 1; });
    const kinds = Object.keys(SG.KINDS).filter((k) => counts[k]);
    if (state.sigKind !== 'all' && !counts[state.sigKind]) state.sigKind = 'all';
    wrap.appendChild(el('div', { class: 'card intro' }, el('p', null,
      '每項端倪都係一條寫明門檻嘅規則加數字證據（見 src/signals.js）。佢哋描述「大戶持倉／價量發生咗咩事」，',
      el('b', { text: '唔預測之後行情，亦唔係買賣建議' }), '。')));
    wrap.appendChild(el('div', { class: 'chips', role: 'group', 'aria-label': '端倪類別' },
      [['all', '全部', d.sig.length]].concat(kinds.map((k) => [k, SG.KINDS[k], counts[k]])).map(([k, lab, n]) =>
        el('button', { type: 'button', class: 'fchip' + (state.sigKind === k ? ' on' : ''), 'aria-pressed': String(state.sigKind === k),
          onclick: () => { state.sigKind = k; render(); } }, `${lab} ${n}`))));
    const list = d.sig.filter((s) => state.sigKind === 'all' || s.kind === state.sigKind);
    wrap.appendChild(list.length ? el('div', { class: 'siglist wide' }, list.map(signalItem)) : empty('呢個設定下未有符合條件嘅端倪。'));
    return wrap;
  }

  /* ================= 場外資金 ================= */
  function viewLiquidity() {
    const liq = ctx.liquidity(), wrap = el('div', { class: 'stack' });
    wrap.appendChild(el('div', { class: 'card intro' }, el('p', null,
      '場外資金 = 未投入風險資產嘅現金類資金；淨流動性 = 聯儲局資產 − 財政部 TGA − 隔夜逆回購（RRP）。',
      '每張圖只有一個量度、一條軸，所以唔同尺度嘅數列分開畫。')));
    const keys = [['mmf_retail', '零售貨幣基金（每週）'], ['mmf_total', '貨幣基金總資產（季度）'], ['net_liq', '淨流動性'], ['stable', '穩定幣總供應'],
                  ['fed_assets', '聯儲局總資產'], ['tga', '財政部 TGA 帳戶'], ['rrp', '隔夜逆回購 RRP']].filter(([k]) => liq[k] && liq[k].stat);
    if (!keys.length) { wrap.appendChild(empty('未有場外資金數據（FRED／DefiLlama）。')); return wrap; }
    const grid = el('div', { class: 'grid-3' });
    keys.forEach(([k, lab]) => {
      const L = liq[k], s = L.stat, B9 = 1e9;
      const pts = L.points.filter((p) => E.daysBetween(p[0], s.date) <= 365 * 5);
      const step = Math.max(1, Math.floor(pts.length / 300)), th = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
      grid.appendChild(card({
        id: 'liq-' + k, title: lab, sub: L.src ? '來源：' + L.src : null,
        chart: (w) => el('div', null,
          el('div', { class: 'liq-head' },
            el('span', { class: 'liq-val', text: fmt(s.last * B9) }),
            el('span', { class: 'liq-d' }, '4週 ', el('b', { text: s.d4w == null ? '—' : fmt(s.d4w * B9, true) }), ' · 13週 ', el('b', { text: s.d13w == null ? '—' : fmt(s.d13w * B9, true) }))),
          C.lineChart({ width: w, height: 150, dates: th.map((p) => p[0]), demo: health.demo,
            series: [{ name: lab, ys: th.map((p) => p[1] * B9), area: 'wash' }],
            fmtY: (v) => fmt(v), fmtTip: (v) => fmt(v), aria: lab + ' 5 年走勢' }),
          el('p', { class: 'liq-foot', text: `近 5 年第 ${Math.round(s.pct5y)} 百分位 · 最新 ${s.date}` })),
        table: () => table([{ label: '日期' }, { label: lab, num: true }],
          th.slice(-24).reverse().map((p) => el('tr', null, td(p[0]), td(fmt(p[1] * B9), 'num'))))
      }));
    });
    wrap.appendChild(grid);
    return wrap;
  }

  /* ================= 方法 ================= */
  function viewMethod() {
    const wrap = el('div', { class: 'stack prose' });
    const sec = (title, ...kids) => el('section', { class: 'card pad' }, el('h2', { class: 'card-title', text: title }), ...kids);
    const ul = (items) => el('ul', null, items.map((t) => el('li', null, t)));
    // 數據源
    const stClass = { ok: 'in', partial: 'warn', demo: 'flip', error: 'out', missing: 'off' };
    const stText = { ok: '正常', partial: '部分成功', demo: '示範', error: '失敗', missing: '未載入' };
    const srcRows = Object.keys(config.SOURCES).map((id) => {
      const cs = config.SOURCES[id], live = (health.sources || []).find((s) => s.id === id) || {};
      const st = live.status || 'missing';
      return el('tr', null, td(el('div', null, el('b', { text: cs.name }), el('div', { class: 'small', text: cs.zh }))),
        td(chip(stText[st] || st, stClass[st] || 'off')), td(live.asOf || '—'), td(cs.lag, 'small'),
        td(live.note || '', 'small'));
    });
    wrap.appendChild(sec('數據來源同狀態',
      el('p', { text: health.demo ? '而家載入嘅係示範數據（虛構）。執行 npm run fetch 會用真實數據取代。'
        : `數據產生時間：${health.generatedAt || '—'}。要更新請喺資料夾執行 npm run fetch。` }),
      table([{ label: '來源' }, { label: '狀態' }, { label: '截至' }, { label: '延遲' }, { label: '備註' }], srcRows),
      el('p', { class: 'small', text: `持倉截至 ${health.asOf.cot || '—'}　價格截至 ${health.asOf.prices || '—'}　場外資金截至 ${health.asOf.liquidity || '—'}　涵蓋 ${health.coverage.marketsUsable}/${health.coverage.marketsTotal} 個期貨市場、${health.coverage.assetsOk}/${health.coverage.assetsTotal} 隻 ETF` })));
    wrap.appendChild(sec('三種數字，三種可信度',
      el('ul', { class: 'defs' },
        el('li', null, chip('實測', 'meas'), ' 直接由官方或市場數據計算，例如 CFTC 淨持倉、ETF 成交額。'),
        el('li', null, chip('推算', 'est'), ' 由實測數字按假設計出，例如「A → B 轉向金額」（按比例分配）。'),
        el('li', null, chip('示範', 'demo'), ' 虛構數據，只用嚟示範介面；有「示範數據」橫額同圖上標記。'))));
    wrap.appendChild(sec('「資金流」點計',
      el('ol', null,
        el('li', { text: 'CFTC 每週五公佈持倉（報告日通常係星期二）。對沖基金／CTA 即係金融期貨嘅 Leveraged Funds、商品期貨嘅 Managed Money。' }),
        el('li', { text: '淨持倉 = 長倉 − 短倉（張數）。每週嘅變動 × 每張合約價值（乘數 × 當週價格）= 當週名義資金流。' }),
        el('li', { text: '喺時間窗內逐週加總，所以價格升跌唔會被當成資金流。同一類資產（例如 ES、NQ、RTY、YM → 美股指數）加埋。' }),
        el('li', { text: '美股指數期貨每季（3、6、9、12 月）轉倉：新舊合約同時存在，未平倉量暫時脹，大戶淨倉會失真，下一週再回落。四隻指數期貨只要有一隻未平倉量單週升 ≥ 8%，呢週就當轉倉週，報告唔採用，變動併入下一週（兩週合計）；最新一週係轉倉週就暫時唔計，美股指數數據慢一週。' }),
        el('li', { text: '「A → B」：將所有減持嘅總額，按比例分配畀所有增持嘅資產（link = 減持額 × 增持額 ÷ 總額）。兩邊總額唔相等，差額顯示做灰色節點。' })),
      el('p', { class: 'small', text: '期貨持倉係名義金額（exposure），唔需要全額現金。真正嘅 ETF 申購／贖回（fund flow）暫時冇免費、全球一致嘅公開來源，所以呢個 app 用「持倉變動」同「ETF 價量」做代理。' })));
    wrap.appendChild(sec('限制，用之前要知',
      ul(['CFTC 數據有延遲：報告日（通常係星期二）嘅持倉，星期五先公佈，睇到嘅已經係 3–10 日前。',
        '只涵蓋美國期貨市場嘅大額持倉者；現貨、場外衍生品，以及中國、歐洲、日本本地市場唔包括。',
        '美債期貨：對沖基金嘅大量淨短倉多數係「基差交易」（同時持有現貨長倉），唔代表睇淡美債，所以預設唔納入配對。',
        '指數期貨持倉亦包含對沖同套利，唔一定係方向性睇法。',
        '轉倉週剔除係保守處理：過去 6 年，轉倉週之後一週，淨倉變動平均回吐約 1/4（標普約 8 成、納指約 1/3，羅素同道指好少），誤差頗大。唔係話轉倉週嘅數字一定錯，只係未必可靠。',
        'ETF 成交額係真實量度，但分唔到買方定賣方主動；「資金壓力」係價量估算。',
        '「轉向」配對係按比例推算，唔代表某筆資金真係由 A 轉去 B。',
        'Yahoo Finance 係非官方接口，只供個人用途，可能隨時改動或失效。',
        '端倪描述已發生嘅事，唔預測之後行情，亦唔構成投資建議。'])));
    wrap.appendChild(sec('詞彙',
      el('dl', null,
        ...[['名義金額（notional）', '合約代表嘅市值，唔係已付出嘅現金。'],
            ['淨持倉', '長倉減短倉。正數 = 淨多，負數 = 淨空。'],
            ['未平倉合約（OI）', '市場上未了結嘅合約總數。「佔未平倉」用嚟比較唔同市場大細。'],
            ['百分位', '同過去 3 年比較，現時排第幾。90 代表比 90% 嘅時間更偏多。'],
            ['σ（標準差）', '今次變動比歷史平均極端幾多倍；±2σ 以上屬少見。'],
            ['基差交易（basis trade）', '同時買現貨債券、沽空債券期貨賺取價差，持倉大但唔係睇淡。'],
            ['Chaikin 資金流（CMF）', '用收市價喺全日高低位置加權成交量計出，+1 代表收市貼近全日高位且放量，−1 相反；屬價量估算。']
        ].flatMap(([t, d]) => [el('dt', { text: t }), el('dd', { text: d })]))));
    // 健康
    const warn = health.issues.filter((i) => i.level === 'warn');
    wrap.appendChild(sec('數據健康檢查',
      el('p', { text: warn.length ? `有 ${warn.length} 項警告、${health.issues.length - warn.length} 項提示。被標記單位可疑嘅市場已自動排除，唔會貢獻資金流。`
        : health.issues.length ? `冇警告；有 ${health.issues.length} 項提示（例如轉倉週處理、價格補位），詳見下面。` : '冇發現問題。' }),
      health.issues.length ? el('details', null, el('summary', { text: '睇詳細' }),
        el('ul', { class: 'issues' }, health.issues.map((i) => el('li', { class: i.level }, el('span', { 'aria-hidden': 'true', text: i.level === 'warn' ? '⚠ ' : 'ℹ ' }), i.text)))) : null));
    return wrap;
  }

  /* ================= 外框：控制列、狀態、主題 ================= */
  const VIEWS = { overview: viewOverview, positioning: viewPositioning, heatmap: viewHeatmap, signals: viewSignals, liquidity: viewLiquidity, method: viewMethod };

  function applyTheme() {
    const r = document.documentElement;
    if (state.theme === 'auto') r.removeAttribute('data-theme'); else r.setAttribute('data-theme', state.theme);
    const b = document.getElementById('theme-btn');
    if (b) b.textContent = '主題：' + (state.theme === 'auto' ? '自動' : state.theme === 'dark' ? '深色' : '淺色');
  }

  function renderStatus() {
    const s = document.getElementById('status');
    s.textContent = '';
    // 狀態圖示用 CSS 畫（實心圓 = 真實、空心圓 = 示範、感嘆號 = 警告），唔靠字體有冇呢啲符號
    if (health.demo) {
      s.appendChild(el('span', { class: 'badge demo' }, el('i', { class: 'bd ring', 'aria-hidden': 'true' }), '示範數據（虛構）'));
    } else {
      s.appendChild(el('span', { class: 'badge live' }, el('i', { class: 'bd solid', 'aria-hidden': 'true' }), '真實數據'));
    }
    s.appendChild(el('span', { class: 'asof', text: `持倉截至 ${health.asOf.cot || '—'} · 價格截至 ${health.asOf.prices || '—'}` }));
    if (health.stale) s.appendChild(el('span', { class: 'badge warn' }, el('i', { class: 'bd bang', 'aria-hidden': 'true', text: '!' }), `持倉數據已 ${health.cotAgeDays} 日未更新`));
    const bn = document.getElementById('banner');
    bn.textContent = '';
    bn.hidden = !health.demo;
    if (health.demo) bn.appendChild(el('p', null, el('b', { text: '示範數據：' }), '以下所有數字都係虛構嘅，只用嚟示範介面，唔可以當真實市場參考。執行 ', el('code', { text: 'npm run fetch' }), ' 載入真實數據。'));
  }

  function renderControls() {
    const c = document.getElementById('controls');
    c.textContent = '';
    const sel = el('select', { id: 'ctl-group', 'aria-label': '大戶類別', onchange: (e) => { state.group = e.target.value; savePrefs(); render(); } },
      Object.keys(config.GROUPS).map((g) => el('option', { value: g, selected: g === state.group, text: config.GROUPS[g].zh })));
    const win = el('div', { class: 'seg', role: 'radiogroup', 'aria-label': '時間窗' },
      config.WINDOWS.map((w) => el('button', { type: 'button', class: 'seg-btn' + (state.weeks === w.weeks ? ' on' : ''), role: 'radio', 'aria-checked': String(state.weeks === w.weeks),
        onclick: () => { state.weeks = w.weeks; savePrefs(); render(); } }, w.zh)));
    const unit = el('div', { class: 'seg', role: 'radiogroup', 'aria-label': '金額單位' },
      [['B', '$B'], ['yi', '億美元']].map(([v, lab]) => el('button', { type: 'button', class: 'seg-btn' + (state.unit === v ? ' on' : ''), role: 'radio', 'aria-checked': String(state.unit === v),
        onclick: () => { state.unit = v; savePrefs(); render(); } }, lab)));
    const rates = el('label', { class: 'chk', title: '對沖基金嘅美債期貨持倉多數係基差交易，金額極大，預設唔納入配對' },
      el('input', { type: 'checkbox', id: 'ctl-rates', checked: state.rates, onchange: (e) => { state.rates = e.target.checked; savePrefs(); render(); } }), '納入美債');
    c.appendChild(el('div', { class: 'ctl' }, el('label', { for: 'ctl-group', text: '大戶類別' }), sel));
    c.appendChild(el('div', { class: 'ctl' }, el('span', { class: 'lab', text: '時間窗' }), win));
    c.appendChild(el('div', { class: 'ctl' }, el('span', { class: 'lab', text: '單位' }), unit));
    c.appendChild(el('div', { class: 'ctl' }, rates));
    if (state.group === 'am') c.appendChild(el('p', { class: 'ctl-note', text: '資管機構只喺金融期貨（股指、美債、貨幣、加密）有數據；黃金等商品冇呢類持倉。' }));
  }

  function renderTabs() {
    const t = document.getElementById('tabs');
    t.textContent = '';
    TABS.forEach(([id, lab]) => t.appendChild(el('a', { href: '#' + id, class: 'tab' + (state.tab === id ? ' on' : ''), role: 'tab', 'aria-selected': String(state.tab === id),
      onclick: (e) => { e.preventDefault(); if (state.tab !== id) { state.tab = id; history.replaceState(null, '', '#' + id); render(); window.scrollTo(0, 0); } } }, lab)));
  }

  function render() {
    C.tipHide();
    pending = [];
    renderTabs(); renderControls(); renderStatus(); applyTheme();
    document.getElementById('controls').hidden = state.tab === 'method';
    const d = derive();
    view.textContent = '';
    view.appendChild(VIEWS[state.tab](d));
    const run = pending; pending = [];
    run.forEach((f) => f());
    const run2 = pending; pending = [];
    run2.forEach((f) => f());
  }

  /* ================= 啟動 ================= */
  const h = location.hash.replace('#', '');
  if (TABS.some((t) => t[0] === h)) state.tab = h;
  window.addEventListener('hashchange', () => {
    const t = location.hash.replace('#', '');
    if (TABS.some((x) => x[0] === t) && t !== state.tab) { state.tab = t; render(); window.scrollTo(0, 0); }
  });
  document.getElementById('theme-btn').addEventListener('click', () => {
    state.theme = state.theme === 'auto' ? 'light' : state.theme === 'light' ? 'dark' : 'auto';
    savePrefs(); render();
  });
  let lastW = view.clientWidth, rt = null;
  window.addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(() => { const w = view.clientWidth; if (Math.abs(w - lastW) > 24) { lastW = w; render(); } }, 150);
  });
  render();
  window.__MF = { ctx, health, state, render };   // 方便喺 console 檢查
})();
