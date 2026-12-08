#!/usr/bin/env node
/**
 * 契约测试：api-shim.js 里 call('x') 的每个方法，后端 generate_handler! 必须真的注册了。
 *
 * 为什么要单独一条：IPC 名字是字符串，拼错、改写、漏注册都不会编译报错，
 * 只会在用户点到那个按钮时静默失败（历史上的「备忘提醒整体错位」「7 个浮层页漏引 shim」
 * 都属于这一类）。这条测试把「字符串契约」变成可失败的断言。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const mainRs = readFileSync(resolve(root, 'src/main.rs'), 'utf8');
const shim = readFileSync(resolve(root, 'ui/api-shim.js'), 'utf8');

// 1) 后端注册的命令名
const block = mainRs.match(/generate_handler!\s*\[([\s\S]*?)\]/);
if (!block) {
  console.error('FAIL 在 src/main.rs 里找不到 generate_handler![...]');
  process.exit(1);
}
const registered = new Set(
  block[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const parts = s.split('::');
      return parts[parts.length - 1].trim();
    }),
);

// 2) shim 实际会 invoke 的命令名
const called = new Set();
for (const m of shim.matchAll(/\bcall\(\s*['"]([A-Za-z0-9_]+)['"]\s*\)/g)) {
  called.add(m[1]);
}

const missing = [...called].filter((n) => !registered.has(n)).sort();
const unused = [...registered].filter((n) => !called.has(n)).sort();

console.log(`后端注册 ${registered.size} 个命令，shim 调用 ${called.size} 个`);

if (missing.length) {
  console.error(`FAIL shim 调用了 ${missing.length} 个后端未注册的命令：`);
  for (const n of missing) console.error(`  - ${n}`);
  process.exit(1);
}

// unused 只是提示，不是失败：有些命令由 Rust 内部或其他窗口直接调
if (unused.length) {
  console.log(`提示 ${unused.length} 个已注册但 shim 未调用：${unused.slice(0, 12).join(', ')}${unused.length > 12 ? ' …' : ''}`);
}

console.log('PASS 契约一致：shim 调用的每个命令后端都注册了');
