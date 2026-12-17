#!/usr/bin/env node
/*
 * 打包成單一 HTML 檔：dist/money-flow.html
 * 將 index.html 引用嘅 <script src="..."> 全部內嵌（包括 data/snapshot.js 示範數據，同埋有嘅話 data/live.js 真實數據），
 * 所以單一檔案就可以用瀏覽器開、傳俾人、或者喺手機睇（唔需要其他檔案）。
 *
 * 用法：node scripts/build-single.mjs [--out dist/money-flow.html]
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const oi = args.indexOf('--out');
const out = resolve(root, oi >= 0 && args[oi + 1] ? args[oi + 1] : 'dist/money-flow.html');

let html = readFileSync(join(root, 'index.html'), 'utf8');
let n = 0;
html = html.replace(/<script src="([^"]+)"><\/script>(?:[ \t]*<!--.*?-->)?/g, (_, src) => {
  if (!existsSync(join(root, src))) return '';                 // 可選檔（例如未抓過真實數據嘅 data/live.js）
  const code = readFileSync(join(root, src), 'utf8');
  n++;
  // 內嵌 script 入面嘅 "</script" 會提早結束標籤，要跳脫
  return '<script>\n/* ' + src + ' */\n' + code.replace(/<\/script/gi, '<\\/script') + '\n</script>';
});
if (!n) throw new Error('index.html 搵唔到任何 <script src>，打包失敗');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html);
console.log('已打包 %d 個 script → %s（%s KB）', n, out, Math.round(Buffer.byteLength(html) / 1024));
