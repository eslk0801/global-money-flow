/*
 * 全球大戶資金流向 — 圖表層（純 SVG / DOM，無外部庫）
 *
 * 規格跟 dataviz 守則：
 *  - 兩極性（流入 / 流出）用藍 ↔ 橙，中間灰；唔用紅綠（港股紅升綠跌、美股相反，容易誤讀）。
 *  - 線 2px；柱 ≤ 24px、數據端 4px 圓角、基線方角；格線 1px 實線、淡色。
 *  - 每個標記都有 tooltip（hover／focus 一樣），所有數值亦可喺「表」視圖讀到。
 *  - 標籤同 tooltip 一律用 textContent，唔用 innerHTML（名稱可能來自外部數據）。
 */
(function (root) {
  'use strict';
  var MF = root.MF = root.MF || {};
  var SVGNS = 'http://www.w3.org/2000/svg';

  /* ================= DOM 小工具 ================= */
  function append(node, kids) {
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (c == null || c === false) continue;
      if (Array.isArray(c)) append(node, c);
      else node.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
    }
  }
  function build(make, tag, attrs) {
    var n = make(tag), k, v;
    if (attrs) {
      for (k in attrs) {
        v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') n.setAttribute('class', v);
        else if (k === 'text') n.textContent = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else n.setAttribute(k, v === true ? '' : v);
      }
    }
    append(n, Array.prototype.slice.call(arguments, 3));
    return n;
  }
  function el(tag, attrs) {
    return build.apply(null, [function (t) { return document.createElement(t); }, tag, attrs].concat(Array.prototype.slice.call(arguments, 2)));
  }
  function svg(tag, attrs) {
    return build.apply(null, [function (t) { return document.createElementNS(SVGNS, t); }, tag, attrs].concat(Array.prototype.slice.call(arguments, 2)));
  }

  /* ================= 顏色 ================= */
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  function hex2rgb(h) {
    h = h.replace('#', '');
    if (h.length === 3) h = h.replace(/(.)/g, '$1$1');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function mix(a, b, t) {
    var x = hex2rgb(a), y = hex2rgb(b), o = [];
    for (var i = 0; i < 3; i++) o.push(Math.round(x[i] + (y[i] - x[i]) * t));
    return 'rgb(' + o.join(',') + ')';
  }
  /** 兩極性色階：每邊 5 級，中間係中性灰。v 正 = 流入（藍），負 = 流出（橙）。 */
  function divColor(v, max) {
    if (v == null || !isFinite(v) || !max) return null;
    var t = Math.min(1, Math.abs(v) / max), step = Math.ceil(t * 5 - 1e-9) / 5;
    if (step === 0) return cssVar('--mid');
    return mix(cssVar('--mid'), v >= 0 ? cssVar('--in') : cssVar('--out'), step * 0.78);
  }

  /** 色塊入面嘅文字：喺白色同近黑兩者之間揀對比較高嗰個 */
  function parseColor(c) {
    if (c.charAt(0) === '#') return hex2rgb(c);
    var m = c.match(/\d+/g);
    return [+m[0], +m[1], +m[2]];
  }
  function lum(rgb) {
    var a = rgb.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
  }
  function inkOn(bg) {
    var L = lum(parseColor(bg));
    return (L + 0.05) / (lum([11, 11, 11]) + 0.05) >= 1.05 / (L + 0.05) ? '#0b0b0b' : '#ffffff';
  }

  /* ================= 文字闊度（中文 1em，英數約 0.58em） ================= */
  function textW(s, size) {
    var w = 0;
    for (var i = 0; i < s.length; i++) w += s.charCodeAt(i) > 255 ? size : size * 0.58;
    return w;
  }

  /* ================= Tooltip ================= */
  var tipEl = null;
  function ensureTip() {
    if (tipEl) return tipEl;
    tipEl = el('div', { id: 'tip', role: 'tooltip', 'aria-hidden': 'true' });
    document.body.appendChild(tipEl);
    document.addEventListener('pointerdown', function (e) {
      if (!(e.target.closest && e.target.closest('[data-tip]'))) tipHide();
    });
    window.addEventListener('scroll', tipHide, { passive: true });
    return tipEl;
  }
  function tipShow(c, x, y) {
    var t = ensureTip();
    t.textContent = '';
    if (c.title) t.appendChild(el('div', { class: 'tip-title', text: c.title }));
    (c.rows || []).forEach(function (r) {
      t.appendChild(el('div', { class: 'tip-row' },
        r.color ? el('i', { class: 'tip-key', style: { background: r.color } }) : null,
        el('span', { class: 'tip-v' + (r.strong === false ? '' : ' strong'), text: r.v }),
        el('span', { class: 'tip-k', text: r.k })));
    });
    if (c.note) t.appendChild(el('div', { class: 'tip-note', text: c.note }));
    t.style.display = 'block';
    t.setAttribute('aria-hidden', 'false');
    var pad = 12, w = t.offsetWidth, h = t.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
    var left = x + 14, top = y - h - 12;
    if (left + w + pad > vw) left = Math.max(pad, x - w - 14);
    if (top < pad) top = Math.min(vh - h - pad, y + 18);
    t.style.left = left + 'px';
    t.style.top = top + 'px';
  }
  function tipHide() { if (tipEl) { tipEl.style.display = 'none'; tipEl.setAttribute('aria-hidden', 'true'); } }
  /** 將 tooltip 綁落一個元素：hover、鍵盤 focus、觸控點擊都會顯示 */
  function attachTip(node, getContent) {
    node.setAttribute('data-tip', '1');
    node.addEventListener('pointermove', function (e) { tipShow(getContent(e), e.clientX, e.clientY); });
    node.addEventListener('pointerleave', function (e) { if (e.pointerType !== 'touch') tipHide(); });
    node.addEventListener('focus', function () {
      var r = node.getBoundingClientRect();
      tipShow(getContent(null), r.left + r.width / 2, r.top);
    });
    node.addEventListener('blur', tipHide);
  }

  /* ================= 刻度 ================= */
  function niceTicks(min, max, n) {
    if (!(max > min)) { max = min + 1; }
    var span = max - min, step = Math.pow(10, Math.floor(Math.log10(span / n))), err = span / n / step;
    if (err >= 7.5) step *= 10; else if (err >= 3.5) step *= 5; else if (err >= 1.5) step *= 2;
    var lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step, out = [];
    for (var v = lo; v <= hi + step * 1e-6; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    return out;
  }

  function demoMark(w, y) {
    return svg('text', { x: w - 4, y: y == null ? 12 : y, 'text-anchor': 'end', class: 'demo-mark' }, '示範數據');
  }

  /* ================= Sankey：賣出方 → 買入方 ================= */
  /**
   * o.sellers / o.buyers : [{id, label, value, signed, pseudo}]  value = 正數（節點粗幼），signed = 實測淨變動（帶正負號）
   * o.links : [{from, to, value}]；o.total；o.fmt(v, plus)；o.width；o.demo
   */
  function sankey(o) {
    var W = Math.max(300, o.width), narrow = W < 520;
    // 節點之間至少隔 28px（minH + gap），咁兩行標籤（約 26px）都唔會疊住隔籬節點
    var labW = narrow ? 104 : 132, nodeW = 12, gap = 12, minH = 16, padT = 16, padB = o.demo ? 22 : 8;
    var nMax = Math.max(o.sellers.length, o.buyers.length);
    var H = Math.max(340, Math.min(540, nMax * 44 + 60)) + (o.demo ? 14 : 0);
    var usable = H - padT - padB;
    var T = o.total || 1;
    function kFor(nodes) {
      var gaps = Math.max(0, nodes.length - 1) * gap, k = (usable - gaps) / T, it, extra, i, h;
      for (it = 0; it < 5; it++) {
        extra = 0;
        for (i = 0; i < nodes.length; i++) { h = nodes[i].value * k; if (h < minH) extra += minH - h; }
        if (!extra) break;
        k = (usable - gaps - extra) / T;
      }
      // 金額係 10^9 級，k 好細；下限要按比例，唔可以係固定數字
      return Math.max(k, 0.05 * usable / T);
    }
    var k = Math.min(kFor(o.sellers), kFor(o.buyers));
    var xL = labW, xR = W - labW - nodeW;
    var pos = {};
    function place(nodes, x, side) {
      var y = padT;
      nodes.forEach(function (n) {
        var h = Math.max(minH, n.value * k);
        pos[side + n.id] = { x: x, y: y, h: h, node: n, side: side, cur: y };
        y += h + gap;
      });
    }
    place(o.sellers, xL, 'L');
    place(o.buyers, xR, 'R');

    var s = svg('svg', { class: 'sankey', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img',
      'aria-label': o.aria || '資金轉向圖' });
    var gRib = svg('g', { class: 'sk-ribbons' }), gNode = svg('g', { class: 'sk-nodes' }), gLab = svg('g', { class: 'sk-labels' });
    s.appendChild(gRib); s.appendChild(gNode); s.appendChild(gLab);

    var ribs = [], nodeEls = {};
    // 同一個節點嘅 link 按對面節點次序排，避免交叉
    var orderR = {}, orderL = {};
    o.buyers.forEach(function (n, i) { orderR[n.id] = i; });
    o.sellers.forEach(function (n, i) { orderL[n.id] = i; });
    var links = o.links.slice().sort(function (a, b) {
      return (orderL[a.from] - orderL[b.from]) || (orderR[a.to] - orderR[b.to]);
    });
    var inLinks = links.slice().sort(function (a, b) {
      return (orderR[a.to] - orderR[b.to]) || (orderL[a.from] - orderL[b.from]);
    });
    var yIn = {};
    inLinks.forEach(function (l) {
      var p = pos['R' + l.to];
      yIn[l.from + '>' + l.to] = p.cur;
      p.cur += l.value * k;
    });
    var yOut = {};
    links.forEach(function (l) {
      var p = pos['L' + l.from];
      yOut[l.from + '>' + l.to] = p.cur;
      p.cur += l.value * k;
    });
    var x0 = xL + nodeW, x1 = xR, mx = (x0 + x1) / 2;
    links.forEach(function (l) {
      var h = l.value * k;
      if (h < 0.3) return;
      var y0 = yOut[l.from + '>' + l.to], y1 = yIn[l.from + '>' + l.to];
      var d = 'M' + x0 + ',' + y0 + 'C' + mx + ',' + y0 + ' ' + mx + ',' + y1 + ' ' + x1 + ',' + y1 +
              'L' + x1 + ',' + (y1 + h) + 'C' + mx + ',' + (y1 + h) + ' ' + mx + ',' + (y0 + h) + ' ' + x0 + ',' + (y0 + h) + 'Z';
      var ln = o.nameOf(l.from), lt = o.nameOf(l.to);
      var p = svg('path', { d: d, class: 'sk-rib', tabindex: 0, role: 'img',
        'aria-label': ln + ' 轉向 ' + lt + '，推算 ' + o.fmt(l.value) });
      p.__link = l;
      attachTip(p, function () {
        return { title: ln + ' → ' + lt,
          rows: [{ k: '推算轉向金額（按比例）', v: o.fmt(l.value) }, { k: '佔總轉向', v: (l.value / T * 100).toFixed(1) + '%', strong: false }],
          note: '配對係推算，唔係實測；實測嘅只有兩邊各自嘅淨變動。' };
      });
      p.addEventListener('pointerenter', function () { hl(function (r) { return r === l; }, [l.from, l.to]); });
      p.addEventListener('focus', function () { hl(function (r) { return r === l; }, [l.from, l.to]); });
      p.addEventListener('pointerleave', unhl);
      p.addEventListener('blur', unhl);
      gRib.appendChild(p);
      ribs.push(p);
    });
    function hl(pred, nodeIds) {
      s.classList.add('has-hl');
      ribs.forEach(function (r) { r.classList.toggle('hl', pred(r.__link)); });
      Object.keys(nodeEls).forEach(function (key) { nodeEls[key].classList.toggle('hl', nodeIds.indexOf(nodeEls[key].__id) >= 0); });
    }
    function unhl() {
      s.classList.remove('has-hl');
      ribs.forEach(function (r) { r.classList.remove('hl'); });
      Object.keys(nodeEls).forEach(function (key) { nodeEls[key].classList.remove('hl'); });
    }

    function drawNodes(nodes, side) {
      nodes.forEach(function (n) {
        var p = pos[side + n.id], isL = side === 'L';
        var cls = 'sk-node ' + (n.pseudo ? 'pseudo' : (isL ? 'out' : 'in'));
        var r = svg('rect', { x: p.x, y: p.y, width: nodeW, height: p.h, rx: 3, class: cls, tabindex: 0, role: 'img',
          'aria-label': n.label + '，' + (n.pseudo ? '差額 ' + o.fmt(n.value) : '實測淨變動 ' + o.fmt(n.signed, true)) });
        r.__id = n.id;
        attachTip(r, function () { return o.nodeTip(n, side); });
        r.addEventListener('pointerenter', function () {
          hl(function (l) { return isL ? l.from === n.id : l.to === n.id; }, [n.id]);
        });
        r.addEventListener('focus', function () {
          hl(function (l) { return isL ? l.from === n.id : l.to === n.id; }, [n.id]);
        });
        r.addEventListener('pointerleave', unhl);
        r.addEventListener('blur', unhl);
        nodeEls[side + n.id] = r;
        gNode.appendChild(r);
        // 標籤：節點夠高 → 兩行（名 + 數）；唔夠 → 一行
        var valTxt = n.pseudo ? o.fmt(n.value) : o.fmt(n.signed, true);
        var tx = isL ? p.x - 7 : p.x + nodeW + 7, anchor = isL ? 'end' : 'start', cy = p.y + p.h / 2;
        // 節點夠高，或者一行放唔晒，就分兩行；否則一行（名 + 數）
        var oneLineW = textW(n.label, 12) + 6 + textW(valTxt, 11);
        var two = p.h >= 30 || oneLineW > labW - 10;
        if (two) {
          gLab.appendChild(svg('text', { x: tx, y: cy - 2, 'text-anchor': anchor, class: 'sk-name' }, n.label));
          gLab.appendChild(svg('text', { x: tx, y: cy + 12, 'text-anchor': anchor, class: 'sk-val' }, valTxt));
        } else {
          gLab.appendChild(svg('text', { x: tx, y: cy + 4, 'text-anchor': anchor, class: 'sk-name' },
            n.label, svg('tspan', { class: 'sk-val', dx: 6 }, valTxt)));
        }
      });
    }
    drawNodes(o.sellers, 'L');
    drawNodes(o.buyers, 'R');
    s.appendChild(svg('text', { x: xL + nodeW, y: 10, class: 'sk-cap', 'text-anchor': 'start' }, '◀ 減持（流出）'));
    s.appendChild(svg('text', { x: xR, y: 10, class: 'sk-cap', 'text-anchor': 'end' }, '增持（流入）▶'));
    if (o.demo) s.appendChild(demoMark(W, H - 4));
    return s;
  }

  /* ================= 兩極性橫條（排名） ================= */
  /** rows: [{id, label, value, muted, mutedText, tip}]；value 正 = 藍（流入），負 = 橙（流出） */
  function divBars(o) {
    var W = Math.max(280, o.width), narrow = W < 420, labW = narrow ? 78 : 104, valW = narrow ? 64 : 76;
    var rowH = 30, barH = 14, padT = 4, padB = 18;
    var rows = o.rows, H = padT + rows.length * rowH + padB;
    var live = rows.filter(function (r) { return !r.muted && isFinite(r.value); });
    var max = Math.max.apply(null, live.map(function (r) { return Math.abs(r.value); }).concat([1]));
    var aw = W - labW - 4, zero = labW + valW + (aw - 2 * valW) / 2, half = (aw - 2 * valW) / 2;
    var s = svg('svg', { class: 'divbars', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': o.aria || '實測淨變動' });
    // 基線
    s.appendChild(svg('line', { x1: zero, x2: zero, y1: 0, y2: padT + rows.length * rowH, class: 'baseline' }));
    rows.forEach(function (r, i) {
      var y = padT + i * rowH, cy = y + rowH / 2;
      var g = svg('g', { class: 'db-row' + (r.muted ? ' muted' : ''), tabindex: 0, role: 'img',
        'aria-label': r.label + (r.muted ? '，' + r.mutedText : '，' + o.fmt(r.value, true)) });
      g.appendChild(svg('rect', { x: 0, y: y, width: W, height: rowH, class: 'db-hit' }));
      g.appendChild(svg('text', { x: labW - 8, y: cy + 4, 'text-anchor': 'end', class: 'db-label' }, r.label));
      if (r.muted) {
        g.appendChild(svg('text', { x: zero + 8, y: cy + 4, class: 'db-muted' }, r.mutedText));
      } else if (isFinite(r.value)) {
        var len = Math.max(r.value === 0 ? 0 : 2, Math.abs(r.value) / max * half), pos = r.value >= 0;
        var x = pos ? zero : zero - len, rr = Math.min(4, len / 2);
        // 數據端 4px 圓角、基線端方角
        var d = pos
          ? 'M' + zero + ',' + (cy - barH / 2) + 'h' + (len - rr) + 'a' + rr + ',' + rr + ' 0 0 1 ' + rr + ',' + rr + 'v' + (barH - 2 * rr) +
            'a' + rr + ',' + rr + ' 0 0 1 ' + (-rr) + ',' + rr + 'h' + (-(len - rr)) + 'z'
          : 'M' + zero + ',' + (cy - barH / 2) + 'h' + (-(len - rr)) + 'a' + rr + ',' + rr + ' 0 0 0 ' + (-rr) + ',' + rr + 'v' + (barH - 2 * rr) +
            'a' + rr + ',' + rr + ' 0 0 0 ' + rr + ',' + rr + 'h' + (len - rr) + 'z';
        if (len > 0) g.appendChild(svg('path', { d: d, class: 'db-bar ' + (pos ? 'in' : 'out') }));
        var vx = pos ? x + len + 6 : x - 6;
        g.appendChild(svg('text', { x: vx, y: cy + 4, 'text-anchor': pos ? 'start' : 'end', class: 'db-val' }, o.fmt(r.value, true)));
      }
      attachTip(g, function () { return r.tip; });
      s.appendChild(g);
    });
    s.appendChild(svg('text', { x: zero - 8, y: H - 4, 'text-anchor': 'end', class: 'db-cap' }, '◀ 減持'));
    s.appendChild(svg('text', { x: zero + 8, y: H - 4, 'text-anchor': 'start', class: 'db-cap' }, '增持 ▶'));
    if (o.demo) s.appendChild(demoMark(W, H - 4));
    return s;
  }

  /* ================= 折線／面積（十字準線 + tooltip） ================= */
  /**
   * o: {width, height, dates:[YYYY-MM-DD], series:[{name, ys:[], area:'wash'|'diverge'|null, color?}],
   *     fmtY(v), fmtTip(v), zero:bool, demo}
   * 單一量度一條軸；兩個唔同尺度嘅量度請用兩個圖（small multiples）。
   */
  var uid = 0;
  function lineChart(o) {
    var W = Math.max(260, o.width), H = o.height || 180;
    var padL = 46, padR = 14, padT = 10, padB = 22;
    var n = o.dates.length, series = o.series;
    var min = Infinity, max = -Infinity;
    series.forEach(function (sr) { sr.ys.forEach(function (v) { if (v != null && isFinite(v)) { if (v < min) min = v; if (v > max) max = v; } }); });
    if (o.zero) { min = Math.min(min, 0); max = Math.max(max, 0); }
    if (!isFinite(min)) { min = 0; max = 1; }
    var ticks = niceTicks(min, max, 4);
    var lo = ticks[0], hi = ticks[ticks.length - 1];
    var t0 = Date.parse(o.dates[0]), t1 = Date.parse(o.dates[n - 1]);
    function X(i) { return padL + (n < 2 || t1 === t0 ? 0 : (Date.parse(o.dates[i]) - t0) / (t1 - t0)) * (W - padL - padR); }
    function Y(v) { return padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB); }
    var s = svg('svg', { class: 'linechart', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': o.aria || '走勢圖' });
    // 格線 + Y 軸刻度
    ticks.forEach(function (tv) {
      s.appendChild(svg('line', { x1: padL, x2: W - padR, y1: Y(tv), y2: Y(tv), class: tv === 0 && o.zero ? 'baseline' : 'grid' }));
      s.appendChild(svg('text', { x: padL - 6, y: Y(tv) + 4, 'text-anchor': 'end', class: 'ax' }, o.fmtY(tv)));
    });
    // X 軸：約 4 個年月標籤
    var nx = W < 420 ? 3 : 5, i;
    for (i = 0; i < nx; i++) {
      var idx = Math.round(i * (n - 1) / (nx - 1)), d = o.dates[idx];
      s.appendChild(svg('text', { x: X(idx), y: H - 5, 'text-anchor': i === 0 ? 'start' : i === nx - 1 ? 'end' : 'middle', class: 'ax' }, d.slice(0, 7)));
    }
    var id = 'lc' + (++uid);
    series.forEach(function (sr, si) {
      var pts = [], first = -1, last = -1;
      for (i = 0; i < n; i++) {
        var v = sr.ys[i];
        if (v == null || !isFinite(v)) continue;
        if (first < 0) first = i;
        last = i;
        pts.push([X(i), Y(v)]);
      }
      if (!pts.length) return;
      var line = pts.map(function (p, j) { return (j ? 'L' : 'M') + p[0].toFixed(1) + ',' + p[1].toFixed(1); }).join('');
      var y0 = Y(Math.max(lo, Math.min(hi, 0)));
      var areaD = line + 'L' + pts[pts.length - 1][0].toFixed(1) + ',' + y0 + 'L' + pts[0][0].toFixed(1) + ',' + y0 + 'Z';
      if (sr.area === 'diverge') {
        var cu = id + 'u' + si, cd = id + 'd' + si;
        s.appendChild(svg('clipPath', { id: cu }, svg('rect', { x: 0, y: 0, width: W, height: y0 })));
        s.appendChild(svg('clipPath', { id: cd }, svg('rect', { x: 0, y: y0, width: W, height: H - y0 })));
        s.appendChild(svg('path', { d: areaD, class: 'area in', 'clip-path': 'url(#' + cu + ')' }));
        s.appendChild(svg('path', { d: areaD, class: 'area out', 'clip-path': 'url(#' + cd + ')' }));
      } else if (sr.area === 'wash') {
        s.appendChild(svg('path', { d: areaD, class: 'area wash' }));
      }
      s.appendChild(svg('path', { d: line, class: 'ln s' + si }));
      var lp = pts[pts.length - 1];
      s.appendChild(svg('circle', { cx: lp[0], cy: lp[1], r: 4, class: 'endpt s' + si }));
    });
    // 十字準線：snap 去最近數據點
    var cross = svg('line', { y1: padT, y2: H - padB, class: 'cross', style: { display: 'none' } });
    var dots = series.map(function (sr, si) { return svg('circle', { r: 4, class: 'endpt s' + si, style: { display: 'none' } }); });
    s.appendChild(cross);
    dots.forEach(function (d) { s.appendChild(d); });
    var hit = svg('rect', { x: padL, y: padT, width: W - padL - padR, height: H - padT - padB, class: 'hit', tabindex: 0 });
    function nearest(px) {
      var best = 0, bd = Infinity;
      for (var j = 0; j < n; j++) { var dd = Math.abs(X(j) - px); if (dd < bd) { bd = dd; best = j; } }
      return best;
    }
    function content(j) {
      return { title: o.dates[j], rows: series.map(function (sr, si) {
        return { k: sr.name, v: sr.ys[j] == null ? '—' : (o.fmtTip || o.fmtY)(sr.ys[j]), color: sr.ys[j] == null ? null : cssVar(si ? '--ink-2' : '--ink') };
      }) };
    }
    function move(j, cx, cy) {
      cross.style.display = ''; cross.setAttribute('x1', X(j)); cross.setAttribute('x2', X(j));
      series.forEach(function (sr, si) {
        if (sr.ys[j] == null) { dots[si].style.display = 'none'; return; }
        dots[si].style.display = ''; dots[si].setAttribute('cx', X(j)); dots[si].setAttribute('cy', Y(sr.ys[j]));
      });
      tipShow(content(j), cx, cy);
    }
    function off() { cross.style.display = 'none'; dots.forEach(function (d) { d.style.display = 'none'; }); tipHide(); }
    hit.addEventListener('pointermove', function (e) {
      var r = s.getBoundingClientRect(), j = nearest(e.clientX - r.left);
      move(j, e.clientX, e.clientY);
    });
    hit.addEventListener('pointerleave', function (e) { if (e.pointerType !== 'touch') off(); });
    var kb = n - 1;
    hit.addEventListener('focus', function () { var r = s.getBoundingClientRect(); move(kb, r.left + X(kb), r.top + padT); });
    hit.addEventListener('blur', off);
    hit.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      kb = Math.max(0, Math.min(n - 1, kb + (e.key === 'ArrowLeft' ? -1 : 1)));
      var r = s.getBoundingClientRect(); move(kb, r.left + X(kb), r.top + padT);
    });
    hit.setAttribute('data-tip', '1');
    s.appendChild(hit);
    if (o.demo) s.appendChild(demoMark(W, 10));
    return s;
  }

  /* ================= 迷你走勢 ================= */
  function spark(values, o) {
    o = o || {};
    var w = o.w || 84, h = o.h || 24, pad = 3;
    var vals = values.filter(function (v) { return v != null && isFinite(v); });
    var s = svg('svg', { class: 'spark', width: w, height: h, viewBox: '0 0 ' + w + ' ' + h, 'aria-hidden': 'true' });
    if (vals.length < 2) return s;
    var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
    if (max === min) { max += 1; min -= 1; }
    var pts = [], n = values.length;
    values.forEach(function (v, i) {
      if (v == null || !isFinite(v)) return;
      pts.push([pad + i / (n - 1) * (w - 2 * pad), pad + (1 - (v - min) / (max - min)) * (h - 2 * pad)]);
    });
    s.appendChild(svg('path', { d: pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ',' + p[1].toFixed(1); }).join(''), class: 'ln spk' }));
    var lp = pts[pts.length - 1];
    s.appendChild(svg('circle', { cx: lp[0], cy: lp[1], r: 3, class: 'endpt spk' }));
    return s;
  }

  MF.charts = {
    el: el, svg: svg, cssVar: cssVar, mix: mix, divColor: divColor, textW: textW, inkOn: inkOn,
    tipShow: tipShow, tipHide: tipHide, attachTip: attachTip,
    sankey: sankey, divBars: divBars, lineChart: lineChart, spark: spark, niceTicks: niceTicks
  };
})(typeof self !== 'undefined' ? self : this);
