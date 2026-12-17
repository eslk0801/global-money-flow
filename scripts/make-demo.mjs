#!/usr/bin/env node
/*
 * 產生示範數據 → data/snapshot.js（同 data/snapshot.json）
 * 用法：node scripts/make-demo.mjs [--today YYYY-MM-DD] [--seed N]
 *
 * ⚠ 示範數據係虛構嘅（meta.mode = 'demo'），介面會顯示「示範數據」橫額。
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const demo = require(join(root, 'src/demo.js'));

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };
const snap = demo.generate({ today: opt('today'), seed: opt('seed') ? Number(opt('seed')) : undefined });

mkdirSync(join(root, 'data'), { recursive: true });
writeFileSync(join(root, 'data/snapshot.json'), JSON.stringify(snap));
writeFileSync(join(root, 'data/snapshot.js'), 'window.MF_SNAPSHOT = ' + JSON.stringify(snap) + ';\n');
console.log('示範數據已寫入 data/snapshot.js（%d 個 CFTC 市場、%d 隻 ETF）',
  snap.cot.markets.length, snap.prices.series.length);
