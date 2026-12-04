'use strict';
/**
 * 模块 A / 搜索 的自动化验收测试（不依赖 Electron，直接跑 Node）
 * 覆盖：规则冲突裁决、dry-run 只读、执行/回撤、已变更文件跳过、目标已存在、
 *      虚拟分类与固化回撤、重复检测、OCR 文本检索、1 万文件量级性能。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { Store } = require('../src/main/store');
const rules = require('../src/main/rules');
const organizer = require('../src/main/organizer');
const { search, normalizeText } = require('../src/main/search');
const { hashFileSync } = require('../src/main/hash');
const guard = require('../src/main/capture-guard');
const { findOffset, findOverlap, Stitcher } = require('../src/main/scroll-stitch');

const results = [];
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  \x1b[32m✓\x1b[0m ${name} \x1b[90m${Date.now() - t0}ms\x1b[0m`);
  } catch (e) {
    failed += 1;
    results.push({ name, ok: false, ms: Date.now() - t0, error: e.message });
    console.log(`  \x1b[31m✗\x1b[0m ${name}\n      \x1b[31m${e.message}\x1b[0m`);
  }
}

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `deskflow-${tag}-`));
}

function treeFingerprint(dir) {
  const out = [];
  const walk = (d) => {
    fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        out.push(`${p}|${st.size}|${Math.round(st.mtimeMs)}`);
      }
    });
  };
  walk(dir);
  return out.sort().join('\n');
}

function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

(async () => {
  console.log('\n\x1b[1mDeskFlow 验收测试\x1b[0m\n');

  /* ---------------- 规则引擎 ---------------- */
  await test('A-2 规则：扩展名 / 正则 / All-Any 匹配', () => {
    const f = { name: 'Invoice_2026.pdf', ext: 'pdf', size: 1024, mtime: Date.now() };
    assert(rules.ruleMatches({ enabled: true, matchMode: 'all', conditions: [{ type: 'ext', values: ['pdf'] }] }, f));
    assert(rules.ruleMatches({ enabled: true, matchMode: 'all', conditions: [{ type: 'nameRegex', pattern: '^Invoice_.*\\.pdf$' }] }, f));
    assert(!rules.ruleMatches({ enabled: true, matchMode: 'all', conditions: [{ type: 'ext', values: ['pdf'] }, { type: 'nameRegex', pattern: '^Report' }] }, f));
    assert(rules.ruleMatches({ enabled: true, matchMode: 'any', conditions: [{ type: 'ext', values: ['pdf'] }, { type: 'nameRegex', pattern: '^Report' }] }, f));
  });

  await test('A-2 规则：非法正则返回 Result，不抛异常', () => {
    const bad = { name: 'bad', target: 'x', enabled: true, matchMode: 'all', conditions: [{ type: 'nameRegex', pattern: '([a-z' }] };
    const v = rules.validateRule(bad);
    assert.strictEqual(v.ok, false);
    assert(v.errors.some((e) => e.message.includes('非法正则')));
    assert.strictEqual(rules.ruleMatches(bad, { name: 'a', ext: 'txt', size: 1, mtime: 1 }), false);
  });

  await test('A-2 规则：目标文件夹拒绝 . / .. 路径穿越', () => {
    const base = { name: 'bad', enabled: true, matchMode: 'all', conditions: [{ type: 'ext', values: ['txt'] }] };
    assert.strictEqual(rules.validateRule(Object.assign({}, base, { target: '..' })).ok, false);
    assert.strictEqual(rules.validateRule(Object.assign({}, base, { target: '.' })).ok, false);
    assert.strictEqual(rules.validateRule(Object.assign({}, base, { target: '文档' })).ok, true);
  });

  await test('A-2 冲突裁决：条件数量更多者优先，同数量按列表顺序', () => {
    const f = { name: 'a.png', ext: 'png', size: 10, mtime: Date.now() };
    const single = { id: 'A', name: '图片', target: '图片', enabled: true, matchMode: 'all', conditions: [{ type: 'ext', values: ['png'] }] };
    const triple = {
      id: 'B', name: '小图', target: '小图', enabled: true, matchMode: 'all',
      conditions: [{ type: 'ext', values: ['png'] }, { type: 'size', min: 1, max: 100 }, { type: 'nameRegex', pattern: '^a' }],
    };
    const pick = rules.pickRule(f, [single, triple]);
    assert.strictEqual(pick.rule.id, 'B');
    assert.deepStrictEqual(pick.conflicts, ['图片']);

    const same1 = { id: 'X', name: 'X', target: 'X', enabled: true, matchMode: 'all', conditions: [{ type: 'ext', values: ['png'] }] };
    const same2 = { id: 'Y', name: 'Y', target: 'Y', enabled: true, matchMode: 'all', conditions: [{ type: 'ext', values: ['png'] }] };
    assert.strictEqual(rules.pickRule(f, [same1, same2]).rule.id, 'X');
  });

  await test('A-2 默认规则有「其他」兜底：未知/无扩展名不会漏掉', () => {
    const list = rules.defaultRules();
    const fig = rules.pickRule({ name: 'a.fig', ext: 'fig', size: 1, mtime: 1 }, list);
    const none = rules.pickRule({ name: 'README', ext: '', size: 1, mtime: 1 }, list);
    const pdf = rules.pickRule({ name: 'a.pdf', ext: 'pdf', size: 1, mtime: 1 }, list);
    assert.strictEqual(fig.rule.target, '其他');
    assert.strictEqual(none.rule.target, '其他');
    assert.strictEqual(pdf.rule.target, '文档');
    assert.deepStrictEqual(pdf.conflicts, [], '兜底规则不应显示成冲突');
  });

  /* ---------------- 扫描 / dry-run ---------------- */
  const root = tmpDir('root');
  const appData = tmpDir('data');
  write(path.join(root, 'a.png'), Buffer.alloc(1200, 1));
  write(path.join(root, 'b.pdf'), Buffer.alloc(2400, 2));
  write(path.join(root, 'c.mp4'), Buffer.alloc(30000, 3));
  write(path.join(root, 'Invoice_2026.pdf'), Buffer.alloc(800, 4));
  write(path.join(root, 'note.md'), 'hello');
  write(path.join(root, 'sub', 'deep.png'), Buffer.alloc(600, 5));

  await test('A-1 扫描：depth=0 只读顶层，depth=1 递归；只触碰元数据', async () => {
    const flat = await organizer.scanDirectory(root, { depth: 0 });
    assert.strictEqual(flat.files.length, 5);
    const deep = await organizer.scanDirectory(root, { depth: 1 });
    assert.strictEqual(deep.files.length, 6);
    assert(deep.durationMs < 5000);
  });

  await test('A-1 dry-run：预览前后目录指纹完全一致（不触碰文件系统）', async () => {
    const before = treeFingerprint(root);
    const scan = await organizer.scanDirectory(root, { depth: 1 });
    const plan = organizer.buildPlan({ rootDir: root, files: scan.files, rules: rules.defaultRules(), mode: 'move' });
    assert(plan.items.length === 6);
    const after = treeFingerprint(root);
    assert.strictEqual(before, after, '预览阶段目录发生了变更');
    assert(!fs.existsSync(path.join(root, '图片')), '预览阶段不应创建目标文件夹');
  });

  /* ---------------- 执行 / 回撤 ---------------- */
  const store = new Store(path.join(appData, 'db.json'));

  await test('A-3 执行：生成目标路径、写入 operations 与 JSON 批次日志', async () => {
    const scan = await organizer.scanDirectory(root, { depth: 0 });
    const plan = organizer.buildPlan({ rootDir: root, files: scan.files, rules: rules.defaultRules(), mode: 'move' });
    const batch = store.createBatch({ mode: 'move', ruleSnapshot: { rules: rules.defaultRules() } });
    store.updateBatch(batch.id, { status: 'previewed' });
    const res = await organizer.executePlan({ store, appDataDir: appData, batchId: batch.id, items: plan.items, rootDir: root, mode: 'move' });
    assert.strictEqual(res.summary.done, 5);
    assert(fs.existsSync(path.join(root, '图片', 'a.png')));
    assert(fs.existsSync(path.join(root, '文档', 'b.pdf')));
    assert(fs.existsSync(path.join(appData, 'journals', batch.id + '.json')));
    const ops = store.opsOfBatch(batch.id);
    assert.strictEqual(ops.length, 5);
    assert(ops.every((o) => o.status === 'done' && o.file_hash && o.file_hash.length === 64));
  });

  await test('A-3 回撤：未变更文件 100% 恢复原路径', async () => {
    const batchId = store.listBatches(1)[0].id;
    const res = await organizer.rollbackBatch({ store, batchId });
    assert.strictEqual(res.status, 'rolled_back');
    assert.strictEqual(res.restored, 5);
    assert(fs.existsSync(path.join(root, 'a.png')));
    assert(!fs.existsSync(path.join(root, '图片', 'a.png')));
  });

  await test('A-3 回撤：已变更文件跳过并报告，不覆盖用户修改', async () => {
    const scan = await organizer.scanDirectory(root, { depth: 0 });
    const plan = organizer.buildPlan({ rootDir: root, files: scan.files, rules: rules.defaultRules(), mode: 'move' });
    const batch = store.createBatch({ mode: 'move', ruleSnapshot: { rules: rules.defaultRules() } });
    await organizer.executePlan({ store, appDataDir: appData, batchId: batch.id, items: plan.items, rootDir: root, mode: 'move' });

    const moved = path.join(root, '图片', 'a.png');
    fs.writeFileSync(moved, 'USER EDITED CONTENT');
    const res = await organizer.rollbackBatch({ store, batchId: batch.id });
    assert.strictEqual(res.status, 'partially_rolled_back');
    assert(res.skipped.some((s) => s.reason.includes('文件已变更')));
    assert.strictEqual(fs.readFileSync(moved, 'utf8'), 'USER EDITED CONTENT', '用户修改被覆盖了');
    // 清理：手工还原，供后续测试
    fs.renameSync(moved, path.join(root, 'a.png'));
  });

  await test('A-3 目标已存在时不覆盖，计入 skipped 并报告', async () => {
    const scan = await organizer.scanDirectory(root, { depth: 0 });
    const plan = organizer.buildPlan({ rootDir: root, files: scan.files, rules: rules.defaultRules(), mode: 'move' });
    const dst = path.join(root, '文档', 'b.pdf');
    // 模拟：规划完成后、执行之前，目标位置被其它程序写入了同名文件
    write(dst, 'EXISTING');
    const batch = store.createBatch({ mode: 'move', ruleSnapshot: {} });
    const res = await organizer.executePlan({ store, appDataDir: appData, batchId: batch.id, items: plan.items, rootDir: root, mode: 'move' });
    assert(res.summary.skipped >= 1, '目标已存在未被计入 skipped');
    assert(res.results.some((r) => /目标已存在/.test(r.error || '')), '缺少「目标已存在」报告');
    assert.strictEqual(fs.readFileSync(dst, 'utf8'), 'EXISTING', '已存在的目标文件被覆盖');
    // 清理：回滚本批次，并移除手工写入的同名文件
    await organizer.rollbackBatch({ store, batchId: batch.id });
    fs.unlinkSync(dst);
  });

  await test('A-3 崩溃恢复：移动已完成但没写 done，撤销时能补记并恢复', async () => {
    const dir = tmpDir('recover');
    const data = tmpDir('recover-data');
    const s = new Store(path.join(data, 'db.json'));
    const src = path.join(dir, '恢复.txt');
    const dst = path.join(dir, '其他', '恢复.txt');
    write(dst, 'hello');
    const batch = s.createBatch({ mode: 'move', ruleSnapshot: {} });
    s.addOperation({
      batch_id: batch.id,
      src_path: src,
      dst_path: dst,
      op_type: 'move',
      file_hash: hashFileSync(dst),
      status: 'preparing',
      error: null,
    });
    const rec = await organizer.recoverBatchOperations({ store: s, batchId: batch.id });
    assert.strictEqual(rec.repaired, 1);
    assert.strictEqual(s.opsOfBatch(batch.id)[0].status, 'done');
    const rb = await organizer.rollbackBatch({ store: s, batchId: batch.id });
    assert.strictEqual(rb.restored, 1);
    assert(fs.existsSync(src), '恢复后源文件不在原位');
    assert(!fs.existsSync(dst), '恢复后目标文件还在');
  });

  await test('A-3 崩溃恢复：源和目标同时存在且内容一致，收尾不覆盖', async () => {
    const dir = tmpDir('recover-same');
    const data = tmpDir('recover-same-data');
    const s = new Store(path.join(data, 'db.json'));
    const src = path.join(dir, 'same.bin');
    const dst = path.join(dir, '其他', 'same.bin');
    write(src, Buffer.from('same-content'));
    write(dst, Buffer.from('same-content'));
    const batch = s.createBatch({ mode: 'move', ruleSnapshot: {} });
    s.addOperation({
      batch_id: batch.id,
      src_path: src,
      dst_path: dst,
      op_type: 'move',
      file_hash: hashFileSync(dst),
      status: 'preparing',
      error: null,
    });
    await organizer.recoverBatchOperations({ store: s, batchId: batch.id });
    assert.strictEqual(s.opsOfBatch(batch.id)[0].status, 'done');
    assert(!fs.existsSync(src), '内容一致时应删掉源文件完成移动');
    assert(fs.readFileSync(dst, 'utf8') === 'same-content');
  });

  await test('A-3 崩溃恢复：源和目标内容不一致时只报告，不删任何一边', async () => {
    const dir = tmpDir('recover-diff');
    const data = tmpDir('recover-diff-data');
    const s = new Store(path.join(data, 'db.json'));
    const src = path.join(dir, 'diff.bin');
    const dst = path.join(dir, '其他', 'diff.bin');
    write(src, 'source');
    write(dst, 'target');
    const batch = s.createBatch({ mode: 'move', ruleSnapshot: {} });
    s.addOperation({
      batch_id: batch.id,
      src_path: src,
      dst_path: dst,
      op_type: 'move',
      file_hash: hashFileSync(dst),
      status: 'preparing',
      error: null,
    });
    await organizer.recoverBatchOperations({ store: s, batchId: batch.id });
    assert.strictEqual(s.opsOfBatch(batch.id)[0].status, 'failed');
    assert(fs.existsSync(src) && fs.existsSync(dst), '内容不一致时不应删除任何一边');
  });

  await test('A-3 跨盘移动：临时文件 + 校验后改名，源文件不丢', async () => {
    const dir = tmpDir('xdev');
    const src = path.join(dir, '跨盘.txt');
    const dst = path.join(dir, '目标', '跨盘.txt');
    write(src, 'cross-device-content');
    const fsp = fs.promises;
    const origRename = fsp.rename;
    let first = true;
    fsp.rename = async (...args) => {
      if (first) {
        first = false;
        const err = new Error('EXDEV');
        err.code = 'EXDEV';
        throw err;
      }
      return origRename.apply(fsp, args);
    };
    try {
      await organizer.moveFile(src, dst, { expectedHash: hashFileSync(src) });
    } finally {
      fsp.rename = origRename;
    }
    assert(!fs.existsSync(src));
    assert.strictEqual(fs.readFileSync(dst, 'utf8'), 'cross-device-content');
    assert(!fs.readdirSync(path.dirname(dst)).some((n) => n.includes('.deskflow-')), '临时文件未清理');
  });

  await test('A-3 跨盘复制失败：不留半截目标、不删源文件', async () => {
    const dir = tmpDir('xdev-fail');
    const src = path.join(dir, '失败.txt');
    const dst = path.join(dir, '目标', '失败.txt');
    write(src, 'source');
    const fsp = fs.promises;
    const origRename = fsp.rename;
    const origCopy = fsp.copyFile;
    fsp.rename = async () => {
      const err = new Error('EXDEV');
      err.code = 'EXDEV';
      throw err;
    };
    fsp.copyFile = async () => {
      const err = new Error('ENOSPC');
      err.code = 'ENOSPC';
      throw err;
    };
    try {
      await assert.rejects(() => organizer.moveFile(src, dst, { expectedHash: hashFileSync(src) }));
    } finally {
      fsp.rename = origRename;
      fsp.copyFile = origCopy;
    }
    assert(fs.existsSync(src), '失败后源文件被删了');
    assert(!fs.existsSync(dst), '失败后留下了目标文件');
    const leftovers = fs.existsSync(path.dirname(dst)) ? fs.readdirSync(path.dirname(dst)) : [];
    assert(!leftovers.some((n) => n.includes('.deskflow-')), '失败后临时文件未清理');
  });

  /* ---------------- 虚拟分类 / 固化 ---------------- */
  await test('A-4 虚拟分类：只写 members 与 virtual_assign，不移动文件', async () => {
    const before = treeFingerprint(root);
    const files = ['a.png', 'c.mp4'].map((n) => {
      const p = path.join(root, n);
      const st = fs.statSync(p);
      return { path: p, name: n, ext: path.extname(n).slice(1), size: st.size, mtime: Math.round(st.mtimeMs) };
    });
    const res = await organizer.assignVirtual({ store, appDataDir: appData, files, categoryName: '素材待定' });
    assert(res.batchId);
    assert.strictEqual(treeFingerprint(root), before, '虚拟分类移动了文件');
    const cat = store.listCategories().find((c) => c.name === '素材待定');
    assert.strictEqual(store.membersOf(cat.id).length, 2);
  });

  await test('A-4 固化：建文件夹并移动；回撤后文件回原位且 members 恢复', async () => {
    const cat = store.listCategories().find((c) => c.name === '素材待定');
    const membersBefore = JSON.stringify(store.snapshotMembers());
    const res = await organizer.solidifyCategory({ store, appDataDir: appData, categoryId: cat.id, rootDir: root });
    assert(res.batchId);
    assert(fs.existsSync(path.join(root, '素材待定', 'a.png')));
    assert.strictEqual(store.membersOf(cat.id).length, 2, '固化后虚拟分类关系应保留');
    assert.strictEqual(store.getBatch(res.batchId).mode, 'move');

    const rb = await organizer.rollbackBatch({ store, batchId: res.batchId });
    assert.strictEqual(rb.status, 'rolled_back');
    assert(fs.existsSync(path.join(root, 'a.png')), '文件未回到原位');
    assert.strictEqual(JSON.stringify(store.snapshotMembers()), membersBefore, 'members 未恢复到固化前状态');
  });

  /* ---------------- 重复检测 ---------------- */
  await test('A-6 重复检测：只报告不删除', async () => {
    write(path.join(root, 'dup1.bin'), 'SAME-CONTENT-1234');
    write(path.join(root, 'dup2.bin'), 'SAME-CONTENT-1234');
    const res = await organizer.findDuplicates({ store, root, depth: 0 });
    const group = res.groups.find((g) => g.files.length === 2 && g.files.some((f) => f.name === 'dup1.bin'));
    assert(group, '未检测到重复组');
    assert(fs.existsSync(path.join(root, 'dup1.bin')) && fs.existsSync(path.join(root, 'dup2.bin')), '重复检测删除了文件');
  });

  /* ---------------- 搜索 ---------------- */
  await test('A-5 搜索：文件名 + OCR 文字 + 分类名命中', () => {
    store.setOcrText(store.findFileByPath(path.join(root, 'a.png')).id, '这是一张发票 发票号码 12306 会议纪要');
    const byOcr = search(store, '发票号码');
    assert(byOcr.length >= 1 && byOcr[0].name === 'a.png');
    assert(byOcr[0].snippet.includes('发票'));
    const byName = search(store, 'invoice');
    assert(byName.some((r) => r.name === 'Invoice_2026.pdf'));
    const byCat = search(store, '素材待定');
    assert(byCat.length >= 1);
  });

  await test('OCR 文本规范化：中文之间的空格被压缩', () => {
    assert.strictEqual(normalizeText('发 票 号 码 12306'), '发票号码 12306');
  });

  /* ---------------- 性能 ---------------- */
  await test('性能：1 万文件 buildPlan ≤5s，搜索 ≤1s', () => {
    const files = Array.from({ length: 10000 }, (_, i) => ({
      path: `C:\\Users\\demo\\Desktop\\file_${i}.${['png', 'pdf', 'mp4', 'txt'][i % 4]}`,
      name: `file_${i}.${['png', 'pdf', 'mp4', 'txt'][i % 4]}`,
      ext: ['png', 'pdf', 'mp4', 'txt'][i % 4],
      size: 1000 + i,
      mtime: Date.now() - i * 1000,
    }));
    const t0 = Date.now();
    const plan = organizer.buildPlan({ rootDir: 'C:\\Users\\demo\\Desktop', files, rules: rules.defaultRules(), mode: 'move' });
    const planMs = Date.now() - t0;
    assert.strictEqual(plan.items.length, 10000);

    const bigStore = new Store(path.join(tmpDir('perf'), 'db.json'));
    files.forEach((f, i) => bigStore.upsertFile(Object.assign({}, f, { ocr_text: i % 3 ? '' : '季度报告 预算 截图文字 ' + i })));
    const t1 = Date.now();
    const hits = search(bigStore, '季度报告');
    const searchMs = Date.now() - t1;
    assert(hits.length > 0);
    assert(planMs < 5000, `buildPlan 用时 ${planMs}ms 超过 5s`);
    assert(searchMs < 1000, `搜索用时 ${searchMs}ms 超过 1s`);
    console.log(`      \x1b[90mplan(1万) ${planMs}ms · search(1万) ${searchMs}ms\x1b[0m`);
  });

  await test('OCR 文本排版：按行框还原换行与分段，不再压成一行', () => {
    const { layoutText } = require('../src/main/ocr.js');
    const txt = layoutText([
      { text: '参会纪律', bbox: [100, 10, 300, 60] },
      { text: '准时参会 不三心二意', bbox: [110, 90, 420, 40] },
      { text: '要求落实到位 把执行力拉满', bbox: [110, 150, 500, 40] },
      { text: '会议', bbox: [400, 320, 120, 60] },
    ]);
    const lines = txt.split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 4, '行数不对：' + JSON.stringify(txt));
    assert(lines[0] === '参会纪律');
    assert(txt.includes('\n\n'), '大间距没有分段');
    // 同一视觉行被拆成两段：要拼回一行，不许多出一个换行
    const same = layoutText([
      { text: '要求', bbox: [10, 10, 60, 30] },
      { text: '落实到位', bbox: [72, 10, 90, 30] },
    ]);
    assert.strictEqual(same.split('\n').length, 1, '同一行被拆行：' + JSON.stringify(same));
  });

  await test('剪贴板历史：持久化 / 搜索 / 删除 / 清空', () => {
    const { ClipStore, MAX_ITEMS } = require('../src/main/clip');
    const dir = tmpDir('clip');
    const cs = new ClipStore({ dir });
    assert.strictEqual(cs.items.length, 0);
    cs.items = [
      { id: 'C1', sig: 't:1', kind: 'text', text: '季度报告 预算', at: Date.now() },
      { id: 'C2', sig: 't:2', kind: 'text', text: '会议记录', at: Date.now() },
    ];
    cs.save();
    const again = new ClipStore({ dir });
    assert.strictEqual(again.items.length, 2, '重载后条目数不对');
    assert.strictEqual(again.list({ query: '季度' }).length, 1, '搜索未命中');
    assert.strictEqual(again.list({ query: '' }).length, 2);
    // 上限裁剪：超出后只留最近 MAX_ITEMS 条
    for (let i = 0; i < MAX_ITEMS + 5; i += 1) again.items.push({ id: 'X' + i, sig: 's' + i, kind: 'text', text: 'x', at: Date.now() });
    again.trim();
    assert.strictEqual(again.items.length, MAX_ITEMS, '超出上限未裁剪');
    assert.deepStrictEqual(again.remove(['C1']), { removed: 1 });
    assert.strictEqual(again.list({ query: '季度' }).length, 0, '删除后仍能搜到');
    const n = again.clear();
    assert(n.removed > 0);
    assert.strictEqual(again.items.length, 0);
    assert(!fs.existsSync(path.join(dir, 'clipboard.json')) || JSON.parse(fs.readFileSync(path.join(dir, 'clipboard.json'), 'utf8')).items.length === 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('剪贴板隐私：保留期清理与临时暂停', () => {
    const { ClipStore } = require('../src/main/clip');
    const dir = tmpDir('clip-privacy');
    const cs = new ClipStore({ dir, retentionDays: 1 });
    const old = Date.now() - 3 * 24 * 3600 * 1000;
    cs.items = [
      { id: 'OLD', sig: 't:old', kind: 'text', text: 'old', at: old },
      { id: 'NEW', sig: 't:new', kind: 'text', text: 'new', at: Date.now() },
    ];
    assert.strictEqual(cs.trimByAge().removed, 1);
    assert.deepStrictEqual(cs.items.map((x) => x.id), ['NEW']);
    const st = cs.pause(15);
    assert.strictEqual(st.paused, true);
    assert.strictEqual(cs.isPaused(), true);
    cs.resume();
    assert.strictEqual(cs.isPaused(), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test('更新检查：版本号比较与 v 前缀', () => {
    const u = require('../src/main/updater');
    assert.strictEqual(u.compareVersion('1.14.0', '1.13.4'), 1);
    assert.strictEqual(u.compareVersion('v1.13.4', '1.13.4'), 0);
    assert.strictEqual(u.compareVersion('1.13.4', '1.14.0'), -1);
  });

  await test('抓屏体检：全黑帧判废、深色壁纸不误判', () => {
    const w = 40;
    const h = 30;
    const black = Buffer.alloc(w * h * 4, 0);
    for (let i = 3; i < black.length; i += 4) black[i] = 255;
    const stBlack = guard.lumaStats(black);
    assert(guard.isMostlyBlack(stBlack), '全黑帧应判为废片');
    assert(stBlack.mean < 1);

    // 深色壁纸：整体很暗，但图标/任务栏有亮像素
    const dark = Buffer.alloc(w * h * 4, 8);
    for (let i = 3; i < dark.length; i += 4) dark[i] = 255;
    for (let i = 0; i < 220; i += 1) {
      const o = i * 4;
      dark[o] = 200;
      dark[o + 1] = 200;
      dark[o + 2] = 200;
    }
    assert(!guard.isMostlyBlack(guard.lumaStats(dark)), '深色壁纸不应被判为黑屏');
    assert(guard.isMostlyBlack(guard.lumaStats(Buffer.alloc(0))), '空帧应按废片处理');
  });

  await test('快捷键校验：Shift+Z 这类会抢打字的组合必须拒收', () => {
    assert.strictEqual(guard.checkAccel('Alt+A').ok, true);
    assert.strictEqual(guard.checkAccel('Control+Shift+A').ok, true);
    assert.strictEqual(guard.checkAccel('Shift+Z').ok, false);
    assert.strictEqual(guard.checkAccel('Z').ok, false);
    assert.strictEqual(guard.checkAccel('').ok, false);
    assert.strictEqual(guard.needsMigration('Shift+Z'), true);
    assert.strictEqual(guard.needsMigration('Alt+A'), false);
    // 系统/通用编辑快捷键不能被抢：Ctrl+X 截图 = 全系统的剪切都变截图
    assert.strictEqual(guard.checkAccel('Ctrl+X').ok, false);
    assert.strictEqual(guard.checkAccel('Control+C').ok, false);
    assert.strictEqual(guard.checkAccel('Control+V').ok, false);
    assert.strictEqual(guard.checkAccel('Control+Shift+X').ok, true, '带 Shift 的组合应放行');
    assert.strictEqual(guard.canonicalAccel('Ctrl+Shift+X'), 'control+shift+x');
  });

  await test('哈希：BLAKE3 输出稳定且为 64 位十六进制', () => {
    const p = path.join(root, 'dup1.bin');
    const h1 = hashFileSync(p);
    const h2 = hashFileSync(p);
    assert.strictEqual(h1, h2);
    assert(/^[0-9a-f]{64}$/.test(h1));
  });

  await test('滚动截图：相邻帧重叠偏移检测与长图拼接', () => {
    const W = 160;
    const H = 100;
    const frame = (off) => {
      const b = Buffer.alloc(W * H * 4);
      for (let y = 0; y < H; y += 1) {
        for (let x = 0; x < W; x += 1) {
          const dy = y + off;
          const i = (y * W + x) * 4;
          b[i] = (x * 7 + dy * 13) % 251;
          b[i + 1] = (x * 3 + dy * 17) % 251;
          b[i + 2] = (x * 11 + dy * 5) % 251;
          b[i + 3] = 255;
        }
      }
      return b;
    };
    assert.strictEqual(findOffset(frame(0), frame(23), W, H).d, 23);
    const st = new Stitcher(W, H, 1000);
    st.addFirst(frame(0));
    st.appendBottom(frame(23), 23);
    assert.strictEqual(st.height, H + 23);
    assert.strictEqual(st.toBitmap().length, W * (H + 23) * 4);
  });

  await test('滚动截图：纯色页面不误判为滚动', () => {
    const W = 160;
    const H = 100;
    const blank = Buffer.alloc(W * H * 4, 255);
    assert.strictEqual(findOffset(blank, blank, W, H).d, 0);
  });

  await test('滚动截图：长图尾部对齐，错位累积与吸顶栏都不再重复贴内容', () => {
    const W = 160;
    const H = 100;
    const P = 900;
    // 非周期内容：每行都不一样（真实页面的文字行同理）
    const page = Buffer.alloc(W * P * 4);
    for (let y = 0; y < P; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        const v = (x * 37 + y * 91 + ((x * y) % 17) * 23) % 251;
        page[i] = v;
        page[i + 1] = (v * 3 + y) % 251;
        page[i + 2] = (v * 7 + x) % 251;
        page[i + 3] = 255;
      }
    }
    const HEAD = 10;
    const frame = (off) => {
      const b = Buffer.alloc(W * H * 4);
      for (let y = 0; y < H; y += 1) {
        const dst = y * W * 4;
        if (y < HEAD) {
          b.fill(240, dst, dst + W * 4);
          for (let x = 0; x < W; x += 1) b[dst + x * 4 + 3] = 255;
          continue;
        }
        page.copy(b, dst, ((off + y) * W) * 4, ((off + y) * W + W) * 4);
      }
      return b;
    };
    const st = new Stitcher(W, H, 20000);
    st.addFirst(frame(0));
    let last = 0;
    for (const off of [7, 19, 44, 45, 96, 160]) {
      const f = frame(off);
      const tailH = Math.min(st.height, H);
      const r = findOverlap(st.tailRows(tailH), tailH, f, W, H);
      assert.ok(r.overlap > 0, `off=${off} 应能对齐`);
      const added = st.appendBottom(f, H - r.overlap);
      assert.strictEqual(added, off - last, `off=${off} 追加行数应等于滚动量`);
      last = off;
    }
    assert.strictEqual(st.height, H + last);

    // 页面没动时不追加任何行（否则就是重复贴一段）
    const still = st.height;
    const f = frame(last);
    const tailH = Math.min(st.height, H);
    const r = findOverlap(st.tailRows(tailH), tailH, f, W, H);
    assert.strictEqual(H - r.overlap, 0);
    assert.strictEqual(st.height, still);
  });

  await test('滚动截图：滚过一整屏对不上时宁可留空缺口，也不重复拼', () => {
    const W = 160;
    const H = 100;
    const page = Buffer.alloc(W * 400 * 4);
    for (let y = 0; y < 400; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        page[i] = (x * 13 + y * 29) % 251;
        page[i + 1] = (x * 5 + y * 61) % 251;
        page[i + 2] = (x * 17 + y * 7) % 251;
        page[i + 3] = 255;
      }
    }
    const frame = (off) => {
      const b = Buffer.alloc(W * H * 4);
      for (let y = 0; y < H; y += 1) {
        page.copy(b, y * W * 4, ((off + y) * W) * 4, ((off + y) * W + W) * 4);
      }
      return b;
    };
    const st = new Stitcher(W, H, 20000);
    st.addFirst(frame(0));
    // 两帧之间几乎整屏：没有可用重叠，必须判定为对不上
    const r = findOverlap(st.tailRows(H), H, frame(198), W, H);
    assert.strictEqual(r.overlap, 0);
  });

  /* ---------------- 汇总 ---------------- */
  const total = results.length;
  const passed = total - failed;
  console.log(`\n\x1b[1m结果：${passed}/${total} 通过\x1b[0m${failed ? `，\x1b[31m${failed} 失败\x1b[0m` : ''}\n`);
  const reportPath = path.join(__dirname, '..', 'test-report.json');
  fs.writeFileSync(
    reportPath,
    JSON.stringify({ at: new Date().toISOString(), platform: process.platform, node: process.version, total, passed, failed, results }, null, 2)
  );
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
