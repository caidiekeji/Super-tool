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
const { Recorder } = require('../src/main/recorder');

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

  await test('A-2 快捷方式一律不整理：内置规则 / 兜底 / 用户自定义规则都不许搬走桌面图标', () => {
    const list = rules.defaultRules();
    // 1) 内置规则 + 兜底规则都不接
    ['a.lnk', 'b.url', 'c.website', 'd.appref-ms'].forEach((name) => {
      const ext = name.split('.').pop();
      const r = rules.pickRule({ name, ext, size: 1, mtime: 1 }, list);
      assert.strictEqual(r.rule, null, name + ' 不该被默认规则整理');
      assert.deepStrictEqual(r.conflicts, [], name + ' 不该报冲突');
    });
    // 2) 用户自建规则明确写了 lnk，也不许接（这正是以前漏掉的口子）
    const custom = [{
      id: 'R1', name: '快捷方式归档', target: '快捷方式', enabled: true, matchMode: 'all',
      conditions: [{ type: 'ext', values: ['lnk', 'url'] }],
    }];
    const r2 = rules.pickRule({ name: '微信.lnk', ext: 'lnk', size: 1, mtime: 1 }, custom);
    assert.strictEqual(r2.rule, null, '用户自定义规则也不能搬走快捷方式');
    assert.strictEqual(r2.skipped, 'shortcut');
    // 3) 同一条规则对普通文件仍然生效，别把功能一起关了
    const r3 = rules.pickRule({ name: 'x.lnk.txt', ext: 'txt', size: 1, mtime: 1 }, [
      { id: 'R2', name: '文档', target: '文档', enabled: true, matchMode: 'all', conditions: [{ type: 'ext', values: ['txt'] }] },
    ]);
    assert.strictEqual(r3.rule.target, '文档');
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

  await test('滚动截图：固定底栏不参与匹配，也不被贴进长图', () => {
    const W = 160;
    const H = 100;
    const FOOT = 18;
    const P = 600;
    const page = Buffer.alloc(W * P * 4);
    for (let y = 0; y < P; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        page[i] = (x * 29 + y * 53) % 251;
        page[i + 1] = (x * 7 + y * 97) % 251;
        page[i + 2] = (x * 19 + y * 11) % 251;
        page[i + 3] = 255;
      }
    }
    // 固定底栏：每一帧都是同一块，正是旧实现「尾部永远对不上」的元凶
    const frame = (off) => {
      const b = Buffer.alloc(W * H * 4);
      for (let y = 0; y < H - FOOT; y += 1) {
        page.copy(b, y * W * 4, ((off + y) * W) * 4, ((off + y) * W + W) * 4);
      }
      for (let y = H - FOOT; y < H; y += 1) {
        for (let x = 0; x < W; x += 1) {
          const i = (y * W + x) * 4;
          b[i] = 24;
          b[i + 1] = 32;
          b[i + 2] = 40;
          b[i + 3] = 255;
        }
      }
      return b;
    };
    const st = new Stitcher(W, H, 20000);
    st.addFirst(frame(0), 0, H - FOOT);
    let last = 0;
    for (const off of [11, 27, 63, 120]) {
      const f = frame(off);
      const tailH = Math.min(st.height, H);
      const r = findOverlap(st.tailRows(tailH), tailH, f, W, H, { bottomFixed: FOOT });
      assert.ok(r.overlap > 0, `off=${off} 应能对齐`);
      const added = st.appendRange(f, r.overlap, H - FOOT);
      assert.strictEqual(added, off - last, `off=${off} 追加行数应等于滚动量`);
      last = off;
    }
    assert.strictEqual(st.height, H - FOOT + last);
  });

  await test('滚动截图：重复行页面上不靠猜，宁可不拼', () => {
    const W = 160;
    const H = 100;
    const PERIOD = 12;
    // 每 12 行完全重复（表格/代码行），任何整周期位移都能对上 → 必须判为不敢拼
    const rows = [];
    for (let y = 0; y < PERIOD; y += 1) {
      const b = Buffer.alloc(W * 4);
      for (let x = 0; x < W; x += 1) {
        b[x * 4] = (x * 31 + y * 17) % 251;
        b[x * 4 + 1] = (x * 11 + y * 43) % 251;
        b[x * 4 + 2] = (x * 5 + y * 71) % 251;
        b[x * 4 + 3] = 255;
      }
      rows.push(b);
    }
    const frame = (off) => {
      const b = Buffer.alloc(W * H * 4);
      for (let y = 0; y < H; y += 1) rows[(off + y) % PERIOD].copy(b, y * W * 4);
      return b;
    };
    const st = new Stitcher(W, H, 20000);
    st.addFirst(frame(0));
    const r = findOverlap(st.tailRows(H), H, frame(36), W, H);
    assert.strictEqual(r.overlap, 0, '纯周期内容必须拒拼');
    assert.strictEqual(r.ambiguous, true, '要标记为重复纹理，方便提示用户');
  });

  await test('滚动截图：向上回滚安静忽略，不记失败、不重拼', async () => {
    const { ScrollSession } = require('../src/main/scroll');
    const { rowSignature } = require('../src/main/scroll-stitch');
    const W = 120;
    const H = 90;
    const P = 600;
    const page = Buffer.alloc(W * P * 4);
    for (let y = 0; y < P; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        page[i] = (x * 23 + y * 71 + ((x * y) % 13) * 19) % 251;
        page[i + 1] = (x * 11 + y * 37) % 251;
        page[i + 2] = (x * 7 + y * 13) % 251;
        page[i + 3] = 255;
      }
    }
    const frameAt = (off) => {
      const b = Buffer.alloc(W * H * 4);
      page.copy(b, 0, off * W * 4, (off + H) * W * 4);
      return { bytes: b, width: W, height: H };
    };
    // 先验证纯函数的判别方向：向下滚不是回滚，向上滚才是
    const sigAt = (off) => rowSignature(Buffer.from(frameAt(off).bytes.subarray(0, W * H * 4)), W, H);
    const st = require('../src/main/scroll-stitch');
    assert.strictEqual(st.isScrolledUp(sigAt(0), sigAt(30), 0, 0), false, '向下滚不能判成回滚');
    assert.strictEqual(st.isScrolledUp(sigAt(60), sigAt(30), 0, 0), true, '向上滚要判成回滚');
    assert.strictEqual(st.isScrolledUp(sigAt(30), sigAt(30), 0, 0), false, '页面没动不能判成回滚');

    const seq = [0, 0, 30, 60, 30, 60, 90];
    let i = 0;
    const progress = [];
    const session = new ScrollSession({
      rect: { x: 0, y: 0, w: W, h: H },
      dir: '/tmp/deskflow-scroll-ut-' + process.pid,
      capture: async () => frameAt(seq[Math.min(i++, seq.length - 1)]),
      onProgress: (frames, height, hint, screens) => progress.push({ frames, height, hint, screens }),
    });
    for (let n = 0; n < seq.length; n += 1) await session.tick();
    assert.strictEqual(session.misses, 0, '向上回滚不应被计成没接上');
    assert.strictEqual(session.estimatedHeight(), H + 90, '只有真正向下滚过的 30+30+30 行进长图，不重复');
    assert.ok(progress.some((p) => p.screens > 1), '进度要带折算屏数');
    assert.ok(progress.some((p) => /向上回滚/.test(p.hint || '')), '回滚时给出提示而不是报错');
    session.cleanup();
    session.stop();
  });

  await test('滚动截图：达到长度上限后自动触发收尾回调', async () => {
    const { ScrollSession } = require('../src/main/scroll');
    const W = 60;
    const H = 60;
    const page = Buffer.alloc(W * 400 * 4);
    for (let y = 0; y < 400; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        page[i] = (x * 31 + y * 17) % 251;
        page[i + 1] = (x * 3 + y * 29) % 251;
        page[i + 2] = (x * 13 + y * 7) % 251;
        page[i + 3] = 255;
      }
    }
    const frameAt = (off) => {
      const b = Buffer.alloc(W * H * 4);
      page.copy(b, 0, off * W * 4, (off + H) * W * 4);
      return { bytes: b, width: W, height: H };
    };
    let off = 0;
    let limitCalls = 0;
    const session = new ScrollSession({
      rect: { x: 0, y: 0, w: W, h: H },
      dir: '/tmp/deskflow-scroll-ut-limit-' + process.pid,
      capture: async () => frameAt(off),
      onProgress: () => {},
    });
    session.maxHeight = H + 70;
    session.onLimit = () => { limitCalls += 1; };
    await session.tick(); // 首帧压着
    off = 0;
    await session.tick(); // 建长图
    for (const d of [25, 50, 75, 100, 125]) {
      if (session.limitReached) break;
      off = d;
      await session.tick();
    }
    assert.strictEqual(session.limitReached, true, '超过 maxHeight 应进入触顶状态');
    assert.strictEqual(limitCalls, 1, '触顶后要通知主进程收尾，且只通知一次');
    assert.ok(session.estimatedHeight() <= session.maxHeight, '长图高度不超过上限');
    session.cleanup();
    session.stop();
  });

  /* ---------------- 视频压缩（1.15.0） ---------------- */
  const cmp = require('../src/main/compressor');
  const ffmpegOk = (() => {
    try {
      const r = require('child_process').spawnSync(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg', ['-version'], { encoding: 'utf8' });
      return r.status === 0;
    } catch (_) {
      return false;
    }
  })();

  await test('压缩：档位收敛与非法输入回落', () => {
    const std = cmp.normalizeOptions({ preset: 'std' });
    assert.strictEqual(std.crf, 26);
    assert.strictEqual(std.maxHeight, 720);
    assert.strictEqual(cmp.normalizeOptions({ preset: 'nope' }).key, 'std');
    const custom = cmp.normalizeOptions({ preset: 'custom', custom: { maxHeight: 1080, crf: 99, fpsCap: 15 } });
    assert.strictEqual(custom.maxHeight, 1080);
    assert.strictEqual(custom.crf, 34, 'CRF 必须夹在 16~34');
    assert.strictEqual(custom.fpsCap, 15);
  });

  await test('压缩：目标画幅只缩不放、宽高取偶数', () => {
    assert.deepStrictEqual(cmp.targetGeometry(1920, 1080, 720), { width: 1280, height: 720, scaled: true });
    assert.deepStrictEqual(cmp.targetGeometry(1280, 720, 1080), { width: 1280, height: 720, scaled: false });
    const odd = cmp.targetGeometry(1365, 767, 0);
    assert.strictEqual(odd.width % 2, 0);
    assert.strictEqual(odd.height % 2, 0);
    assert.strictEqual(cmp.targetGeometry(0, 0, 720).width, 0);
  });

  await test('压缩：ffmpeg -progress 解析', () => {
    assert.deepStrictEqual(cmp.parseProgressLine('out_time_ms=2500000'), { timeMs: 2500 });
    assert.deepStrictEqual(cmp.parseProgressLine('out_time_us=3000000'), { timeMs: 3000 });
    assert.deepStrictEqual(cmp.parseProgressLine('speed=2.5x'), { speed: 2.5 });
    assert.deepStrictEqual(cmp.parseProgressLine('total_size=1048576'), { outBytes: 1048576 });
    assert.deepStrictEqual(cmp.parseProgressLine('progress=end'), { done: true });
    assert.strictEqual(cmp.parseProgressLine('bitrate=1234kbits/s'), null);
    assert.strictEqual(cmp.parseProgressLine(''), null);
  });

  await test('压缩：从 ffmpeg -i 输出识别宽高/时长/音轨', () => {
    const text = 'Duration: 00:00:08.02, start: 0.000000, bitrate: 1732 kb/s\n' +
      '  Stream #0:0: Video: vp9 (Profile 0), yuv420p(tv), 1920x1080, SAR 1:1 DAR 16:9, 30 fps, 30 tbr\n' +
      '  Stream #0:1: Audio: opus, 48000 Hz, stereo, fltp\n';
    const p = cmp.parseProbeText(text);
    assert.strictEqual(p.width, 1920);
    assert.strictEqual(p.height, 1080);
    assert.strictEqual(p.fps, 30);
    assert.strictEqual(p.durationMs, 8020);
    assert.strictEqual(p.hasAudio, true);
  });

  await test('压缩：体积预估不夸大、档位越低越小', () => {
    const base = { sourceBytes: 10 * 1024 * 1024, durationMs: 30000, width: 1920, height: 1080, fps: 30 };
    const high = cmp.estimateBytes(Object.assign({ opts: cmp.normalizeOptions({ preset: 'high' }) }, base));
    const std = cmp.estimateBytes(Object.assign({ opts: cmp.normalizeOptions({ preset: 'std' }) }, base));
    const small = cmp.estimateBytes(Object.assign({ opts: cmp.normalizeOptions({ preset: 'small' }) }, base));
    assert.ok(high > std && std > small, `档位体积应递减：${high} / ${std} / ${small}`);
    assert.ok(high <= base.sourceBytes * 0.92, '预估不应超过原片');
    assert.ok(small > 64 * 1024);
  });

  await test('压缩：编码参数包含 H.264 / CRF / 只在需要时缩放', () => {
    const opts = cmp.normalizeOptions({ preset: 'std' });
    const a = cmp.buildArgs({ input: 'in.webm', output: 'out.tmp.mp4', opts, probe: { width: 1920, height: 1080 } });
    assert.ok(a.includes('libx264'));
    assert.ok(a.includes('-crf') && a.includes('26'));
    assert.ok(a.includes('scale=-2:720'));
    assert.ok(a.includes('+faststart'));
    const b = cmp.buildArgs({ input: 'in.webm', output: 'out.mp4', opts, probe: { width: 1280, height: 720 } });
    assert.ok(!b.some((x) => String(x).startsWith('scale=')), '源片不比目标大时不能缩放');
  });

  await test('压缩：真编码一遍（WebM→MP4、体积变小、写入索引）', async () => {
    if (!ffmpegOk) {
      console.log('      \x1b[90m跳过：没有 ffmpeg\x1b[0m');
      return;
    }
    const { spawnSync } = require('child_process');
    const dir = tmpDir('cmp');
    const src = path.join(dir, 'R1.webm');
    const gen = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=30:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libvpx-vp9', '-b:v', '1M', '-c:a', 'libopus', src]);
    assert.strictEqual(gen.status, 0, '生成测试视频失败');
    const store = new Store(path.join(dir, 'db.json'));
    store.addRecording({
      id: 'R1', file: src, mode: 'full', width: 960, height: 540, fps: 30, mime: 'video/webm',
      ms: 3000, bytes: fs.statSync(src).size, created_at: Date.now(), status: 'done',
    });
    const c = new cmp.Compressor({ store, getDir: () => dir, resolveFfmpeg: () => ({ bin: 'ffmpeg', version: 'test', searched: [] }) });
    const events = [];
    await new Promise((resolve, reject) => {
      c.start({ id: 'R1', preset: 'small' }, (ev) => {
        events.push(ev.type);
        if (ev.type === 'done') {
          try {
            const rec = ev.recording;
            assert.ok(fs.existsSync(rec.file), '输出文件应存在');
            assert.strictEqual(rec.mime, 'video/mp4');
            assert.ok(rec.bytes < ev.source.bytes, '压完必须更小');
            assert.ok(rec.derivedFrom === 'R1');
            const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', rec.file], { encoding: 'utf8' });
            assert.ok(/Video: h264/.test(probe.stderr), '输出应为 H.264');
            assert.ok(/Audio: aac/.test(probe.stderr), '音轨应转成 AAC');
            assert.strictEqual(store.getRecording('R1').compressedTo, rec.id);
            assert.ok(events.includes('progress'), '应有进度事件');
            resolve();
          } catch (e) {
            reject(e);
          }
        } else if (ev.type === 'error') {
          reject(new Error(ev.message + ' ' + (ev.detail || '')));
        }
      });
    });
    assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.part.mp4')), '临时文件要清干净');
  });

  await test('压缩：任意视频（独立页）走 planPath / start，不写录像索引', async () => {
    if (!ffmpegOk) {
      console.log('      \x1b[90m跳过：没有 ffmpeg\x1b[0m');
      return;
    }
    const { spawnSync } = require('child_process');
    const dir = tmpDir('vf');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const src = path.join(dir, '外部片子.mp4');
    const gen = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18', '-c:a', 'aac', src]);
    assert.strictEqual(gen.status, 0, '生成测试视频失败');

    const store = new Store(path.join(dir, 'db.json'));
    const c = new cmp.Compressor({ store, getDir: () => dir, resolveFfmpeg: () => ({ bin: 'ffmpeg', version: 'test', searched: [] }) });

    const plan = c.planPath({ file: src, preset: 'std' });
    assert.strictEqual(plan.ok, true);
    assert.ok(plan.source.width === 1280 && plan.source.height === 720, '应读出真实分辨率');
    assert.ok(plan.estimateBytes > 0 && plan.estimateBytes <= plan.source.bytes, '预估不能超过原片');

    let thrown = false;
    try {
      c.planPath({ file: path.join(dir, '不存在的视频.mp4'), preset: 'std' });
    } catch (_) {
      thrown = true;
    }
    assert.ok(thrown, '文件不存在要报错，不能静默返回');
  });

  await test('压缩：独立压缩输出到指定目录且不改动录制库', async () => {
    if (!ffmpegOk) {
      console.log('      \x1b[90m跳过：没有 ffmpeg\x1b[0m');
      return;
    }
    const { spawnSync } = require('child_process');
    const dir = tmpDir('vf2');
    const outDir = path.join(dir, '输出');
    fs.mkdirSync(outDir, { recursive: true });
    const src = path.join(dir, '访谈.mp4');
    const gen = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=520:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-c:a', 'aac', src]);
    assert.strictEqual(gen.status, 0, '生成测试视频失败');

    const store = new Store(path.join(dir, 'db.json'));
    const before = (store.listRecordings ? store.listRecordings() : []).length;
    const c = new cmp.Compressor({ store, getDir: () => dir, resolveFfmpeg: () => ({ bin: 'ffmpeg', version: 'test', searched: [] }) });

    const out = await new Promise((resolve, reject) => {
      c.start({ file: src, outDir, preset: 'small' }, (ev) => {
        if (ev.type === 'done') resolve(ev);
        else if (ev.type === 'error') reject(new Error(ev.message + ' ' + (ev.detail || '')));
      });
    });
    assert.ok(fs.existsSync(out.file), '输出文件应存在');
    assert.strictEqual(path.dirname(out.file), outDir, '应落在指定目录');
    assert.ok(/访谈-compressed\.mp4$/.test(out.file), '输出命名应带 -compressed');
    assert.ok(out.bytes < out.source.bytes, '压完必须更小');
    assert.ok(out.ratio > 0.3, '1080p 降到 480p 应有明显收益');
    const after = (store.listRecordings ? store.listRecordings() : []).length;
    assert.strictEqual(after, before, '独立压缩不应写入录像索引');
    const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', out.file], { encoding: 'utf8' });
    assert.ok(/Video: h264/.test(probe.stderr) && /480/.test(probe.stderr), '应为 480p 的 H.264');
    assert.ok(!fs.readdirSync(outDir).some((f) => f.endsWith('.part.mp4')), '临时文件要清干净');
  });

  /* ---------------- 性能回归（卡顿修复护栏） ---------------- */
  await test('性能：1 万文件建索引 <300ms（原为 9s 级 O(F²) 查找）', () => {
    const dir = tmpDir('idx');
    const s2 = new Store(path.join(dir, 'db.json'));
    const rows = Array.from({ length: 10000 }, (_, i) => ({
      path: `C:\\Users\\demo\\Desktop\\f_${i}.txt`,
      name: `f_${i}.txt`,
      ext: 'txt',
      size: i,
      mtime: Date.now() - i,
    }));
    const t0 = Date.now();
    s2.upsertFiles(rows);
    const upsertMs = Date.now() - t0;
    const t1 = Date.now();
    for (let i = 0; i < 10000; i += 1) s2.findFileByPath(`C:\\Users\\demo\\Desktop\\f_${i}.txt`);
    const lookupMs = Date.now() - t1;
    assert.strictEqual(s2.data.files.length, 10000);
    assert(upsertMs < 300, `批量索引 ${upsertMs}ms 超过 300ms`);
    assert(lookupMs < 60, `1 万次路径查找 ${lookupMs}ms 超过 60ms`);
    console.log(`      \x1b[90mindex(1万) ${upsertMs}ms · lookup(1万) ${lookupMs}ms\x1b[0m`);
  });

  await test('性能：1 万文件搜索 <200ms，且不重复把 OCR 文本小写化', () => {
    const dir = tmpDir('srch');
    const s3 = new Store(path.join(dir, 'db.json'));
    const ocr = '会议纪要 报销 发票 项目 周报 客户 合同 '.repeat(50);
    const rows = Array.from({ length: 10000 }, (_, i) => ({
      path: `C:\\d\\f_${i}.png`,
      name: `f_${i}.png`,
      ext: 'png',
      size: 1,
      mtime: 1,
      ocr_text: ocr,
    }));
    s3.upsertFiles(rows);
    for (let i = 0; i < 20000; i += 1) s3.data.members.push({ category_id: (i % 10) + 1, file_id: (i % 10000) + 1 });
    for (let i = 0; i < 10; i += 1) s3.data.categories.push({ id: i + 1, name: '分类' + i, parent_id: null });
    search(s3, '发票');
    const t0 = Date.now();
    const hits = search(s3, '发票');
    const ms = Date.now() - t0;
    assert(hits.length > 0);
    assert(ms < 200, `1 万文件搜索 ${ms}ms 超过 200ms`);
    console.log(`      \x1b[90msearch(1万, 2.5KB OCR) ${ms}ms\x1b[0m`);
  });

  await test('索引裁剪：只清磁盘上确实消失的文件，不误删子目录与截图行', () => {
    const dir = tmpDir('prune');
    const rootDir = path.join(dir, 'Desktop');
    fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
    const keepTop = path.join(rootDir, 'keep.txt');
    const goneTop = path.join(rootDir, 'gone.txt');
    const inSub = path.join(rootDir, 'sub', 'deep.txt');
    write(keepTop, 'k');
    write(inSub, 'd');
    const s4 = new Store(path.join(dir, 'db.json'));
    s4.upsertFiles([
      { path: keepTop, name: 'keep.txt', ext: 'txt', size: 1, mtime: 1 },
      { path: goneTop, name: 'gone.txt', ext: 'txt', size: 1, mtime: 1 },
      { path: inSub, name: 'deep.txt', ext: 'txt', size: 1, mtime: 1 },
    ]);
    s4.upsertFile({ path: path.join(dir, 'shot.png'), name: 'shot.png', ext: 'png', size: 1, mtime: 1, source_type: 'screenshot' });
    // 深度 0 扫描：只看到 keep.txt
    const r = s4.pruneMissingUnder(rootDir, new Set([keepTop.toLowerCase()]));
    assert.strictEqual(r.removed, 1, '只应清掉确实不存在的 gone.txt');
    assert(s4.findFileByPath(keepTop), '存在文件不能被裁剪');
    assert(s4.findFileByPath(inSub), '未扫描到的子目录文件不能被裁剪');
    assert(s4.findFileByPath(path.join(dir, 'shot.png')), '截图索引不能被裁剪');
  });

  await test('落盘：flush() 异步写完后新实例能读到全部数据', async () => {
    const dir = tmpDir('flush');
    const file = path.join(dir, 'db.json');
    const s5 = new Store(file);
    s5.upsertFiles([{ path: 'C:\\a.txt', name: 'a.txt', ext: 'txt', size: 1, mtime: 1 }]);
    s5.setOcrText(s5.findFileByPath('C:\\a.txt').id, '发票 号码');
    await s5.flush();
    const s6 = new Store(file);
    assert.strictEqual(s6.data.files.length, 1, '异步落盘后应能读回');
    assert.strictEqual(s6.lowerOcrOf(s6.findFileByPath('C:\\a.txt')), '发票 号码', '小写缓存应可重建');
  });

  await test('落盘：写盘期间产生的新改动会再写一轮，不丢', async () => {
    const dir = tmpDir('flush2');
    const file = path.join(dir, 'db.json');
    const s7 = new Store(file);
    s7.upsertFile({ path: 'C:\\one.txt', name: 'one.txt', ext: 'txt', size: 1, mtime: 1 });
    const p = s7.flush();
    s7.upsertFile({ path: 'C:\\two.txt', name: 'two.txt', ext: 'txt', size: 1, mtime: 1 });
    await p;
    await s7.flush();
    const s8 = new Store(file);
    assert.strictEqual(s8.data.files.length, 2, '写盘期间的改动被吞掉了');
  });

  await test('历史裁剪：批次与操作行有上限，且保留"上一次整理"可撤销', () => {
    const dir = tmpDir('hist');
    const s9 = new Store(path.join(dir, 'db.json'));
    const journalDir = path.join(dir, 'journals');
    fs.mkdirSync(journalDir, { recursive: true });
    const ids = [];
    let oldest = null;
    for (let i = 0; i < 45; i += 1) {
      const b = s9.createBatch({ mode: 'move', ruleSnapshot: {} });
      ids.push(b.id);
      s9.addOperation({ batch_id: b.id, src_path: 'C:\\x' + i, dst_path: 'C:\\y' + i, op_type: 'move', status: 'done' });
      fs.writeFileSync(path.join(journalDir, b.id + '.json'), '{}');
      if (i === 0) {
        // 最老的一批先标成"上一次整理"（真实时序：执行完才写 config），后续裁剪必须保住它
        oldest = b.id;
        s9.setConfig({ lastOrganizeBatch: oldest });
      }
    }
    s9.pruneHistory({ keepBatchId: oldest });
    const r = s9.pruneHistory({ keepBatchId: oldest });
    assert(s9.data.batches.length <= 41, `批次数应被裁剪，实际 ${s9.data.batches.length}`);
    assert(s9.data.batches.some((b) => b.id === oldest), '"上一次整理"批次不能被裁掉');
    assert(s9.data.operations.every((o) => s9.data.batches.some((b) => b.id === o.batch_id)), '操作行必须属于保留下来的批次');
    assert(s9.data.batches.length < 45, '创建过程就应该开始裁剪，不能攒到 45 个');
    const keptIds = new Set(s9.data.batches.map((b) => b.id));
    const prunedId = ids.find((id) => !keptIds.has(id));
    assert(prunedId, '应至少裁掉一个批次');
    assert(!fs.existsSync(path.join(journalDir, prunedId + '.json')), '被裁批次的 journal 应一并清理');
    assert(fs.existsSync(path.join(journalDir, oldest + '.json')), '保留批次的 journal 不能删');
    assert(typeof r.batches === 'number', '返回值契约：{ batches, ops }');
  });

  await test('截图检索：按 OCR 文字筛历史，且不误伤没识别过的截图', () => {
    const dir = tmpDir('shot-search');
    const st = new Store(path.join(dir, 'db.json'));
    const f1 = st.upsertFile({ path: 'C:\\a\\shot1.png', name: 'shot1.png', ext: 'png', size: 10, mtime: 1, source_type: 'screenshot' });
    st.setOcrText(f1.id, '登录失败 invalid credentials 401');
    const f2 = st.upsertFile({ path: 'C:\\a\\shot2.png', name: 'shot2.png', ext: 'png', size: 10, mtime: 2, source_type: 'screenshot' });
    st.setOcrText(f2.id, '季度报表 汇总');
    const f3 = st.upsertFile({ path: 'C:\\a\\shot3.png', name: 'shot3.png', ext: 'png', size: 10, mtime: 3, source_type: 'screenshot' });
    st.addShot({ id: 's1', file_id: f1.id, source: 'region', at: 1, name: 'shot1.png' });
    st.addShot({ id: 's2', file_id: f2.id, source: 'region', at: 2, name: 'shot2.png' });
    st.addShot({ id: 's3', file_id: f3.id, source: 'fullscreen', at: 3, name: 'shot3.png' });

    const hit = st.listShots({ query: 'login creden' });
    assert.strictEqual(hit.length, 0, '跨词的非连续片段不应命中');
    assert.strictEqual(st.listShots({ query: '401' }).length, 1, '英文数字应能命中');
    assert.strictEqual(st.listShots({ query: '报表' }).length, 1, '中文应能命中');
    assert.strictEqual(st.listShots({ query: '报表 季度' }).length, 1, '多词应同时满足');
    assert.strictEqual(st.listShots({ query: 'shot3' }).length, 1, '文件名也参与匹配');
    assert.strictEqual(st.listShots({ query: '' }).length, 3, '空查询返回全部');
    assert.strictEqual(st.listShots({ query: '401', source: 'fullscreen' }).length, 0, '来源筛选与文字筛选应同时生效');
  });

  await test('录制收尾：没有 ffmpeg 时绝不改文件字节，空文件要判损坏', async () => {
    const dir = tmpDir('rec-finalize');
    const rows = {};
    const fakeStore = {
      addRecording: (r) => { rows[r.id] = r; },
      updateRecording: (id, p) => Object.assign(rows[id], p),
      removeRecording: (id) => delete rows[id],
      getRecording: (id) => rows[id],
    };
    const rec = new Recorder({ store: fakeStore, getDir: () => dir, resolveFfmpeg: () => ({ bin: '' }) });
    // 一段"看起来像 WebM 头"的字节：以前会被 fix-webm-duration 插坏，现在必须原样保留
    const bytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7]);
    const job = rec.begin({});
    rec.chunk(job.id, bytes);
    const out = await rec.end(job.id, { ms: 1500 });
    assert.strictEqual(out.status, 'done', '没有 ffmpeg 时只能说"未补时长"，不能说损坏');
    assert.deepStrictEqual(fs.readFileSync(job.file), bytes, '没有 ffmpeg 时文件字节必须保持原样');
    assert.strictEqual(out.durationPatched, false);

    const empty = rec.begin({});
    const out2 = await rec.end(empty.id, { ms: 0 });
    assert.strictEqual(out2.broken, true, '0 字节必须标记损坏');
    assert.strictEqual(out2.status, 'broken');
    assert.ok(out2.brokenReason, '损坏要带原因，界面上要显示');
  });

  await test('录制收尾：原生 MP4 直接落 .mp4，没有 ffmpeg 时原样保留', async () => {
    const dir = tmpDir('rec-mp4');
    const rows = {};
    const fakeStore = {
      addRecording: (r) => { rows[r.id] = r; },
      updateRecording: (id, p) => Object.assign(rows[id], p),
      removeRecording: (id) => delete rows[id],
      getRecording: (id) => rows[id],
    };
    const rec = new Recorder({ store: fakeStore, getDir: () => dir, resolveFfmpeg: () => ({ bin: '' }) });
    const job = rec.begin({ mime: 'video/mp4;codecs=avc1.42E01E' });
    assert.ok(/\.mp4$/.test(job.file), '原生 MP4 录制应直接写 .mp4 文件');
    const bytes = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    rec.chunk(job.id, bytes);
    const out = await rec.end(job.id, { ms: 800, mime: 'video/mp4;codecs=avc1.42001f' });
    assert.strictEqual(out.status, 'done', '没有 ffmpeg 时不能误判损坏');
    assert.strictEqual(out.file, job.file);
    assert.deepStrictEqual(fs.readFileSync(out.file), bytes, '没有 ffmpeg 时文件字节必须保持原样');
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
