'use strict';
/**
 * 模块 A：文件整理
 * A-1 扫描 + dry-run 预览（只读元数据）
 * A-2 规则引擎（rules.js）
 * A-3 可逆操作日志与回撤（JSON 批次 + 逆序 + 哈希比对）
 * A-4 虚拟分类 + 固化
 * A-5 索引（search.js 使用）
 * A-6 重复候选检测（只报告）
 *
 * 设计基线：
 * - 预览阶段绝不触碰文件系统（不 rename / 不 mkdir），仅读取元数据；
 * - 执行阶段写入 operation 行，失败逐条记录，不中断整批；
 * - 回撤按 operations.id DESC，回撤前比对 BLAKE3，绝不覆盖用户已修改的文件。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { hashFile } = require('./hash');
const { pickRule, validateRule, KEEP_EXTS } = require('./rules');

const IGNORED_NAMES = new Set(['.ds_store', 'desktop.ini', 'thumbs.db', '$recycle.bin', 'system volume information', '.git']);
const UNMATCHED_FOLDER = '其他';

function extOf(name) {
  return path.extname(name).replace(/^\./, '').toLowerCase();
}

/** 把系统错误翻译成用户能行动的中文；原始错误仍保留在 cause 里 */
function friendlyFsError(e) {
  const code = e && e.code;
  const map = {
    EACCES: '没有权限访问这个文件或目录',
    EPERM: '没有权限，或文件正被其他程序占用',
    EBUSY: '文件正被其他程序占用，请关闭后重试',
    ENOSPC: '目标磁盘空间不足',
    ENAMETOOLONG: '路径过长，请缩短文件名或开启 Windows 长路径支持',
    ENOENT: '文件或目录不存在',
    EEXIST: '目标已存在，未覆盖',
    EIO: '读写失败，文件可能被占用或位于 OneDrive 占位文件上',
  };
  const text = map[code] || (e && e.message) || String(e);
  const err = new Error(text);
  err.code = code;
  if (e && e.needsRecovery) err.needsRecovery = true;
  return err;
}

async function walk(dir, depth, acc, skipped) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    skipped.push({ path: dir, reason: '目录不可读：' + (e.code || e.message) });
    return;
  }
  const files = entries.filter((e) => e.isFile() || e.isSymbolicLink());
  const dirs = entries.filter((e) => e.isDirectory());

  const pending = files.map(async (e) => {
    const full = path.join(dir, e.name);
    if (IGNORED_NAMES.has(e.name.toLowerCase())) return;
    try {
      const st = await fsp.stat(full);
      acc.push({
        path: full,
        name: e.name,
        ext: extOf(e.name),
        size: st.size,
        mtime: Math.round(st.mtimeMs),
        isLink: e.isSymbolicLink(),
      });
    } catch (err) {
      skipped.push({ path: full, reason: '无法读取元数据：' + (err.code || err.message) });
    }
  });
  for (let i = 0; i < pending.length; i += 64) {
    await Promise.all(pending.slice(i, i + 64));
  }

  if (depth > 0) {
    for (const d of dirs) {
      if (IGNORED_NAMES.has(d.name.toLowerCase())) continue;
      // eslint-disable-next-line no-await-in-loop
      await walk(path.join(dir, d.name), depth - 1, acc, skipped);
    }
  }
}

/**
 * A-1 扫描：只读元数据
 * @returns {Promise<{root:string, files:Array, skipped:Array, durationMs:number}>}
 */
async function scanDirectory(root, { depth = 0 } = {}) {
  const t0 = Date.now();
  const files = [];
  const skipped = [];
  if (!root || !fs.existsSync(root)) {
    return { root, files, skipped: [{ path: root || '(空)', reason: '目录不存在' }], durationMs: Date.now() - t0 };
  }
  await walk(root, Math.max(0, Number(depth) || 0), files, skipped);
  files.sort((a, b) => b.mtime - a.mtime);
  return { root, files, skipped, durationMs: Date.now() - t0 };
}

function makeDirNameCache() {
  const cache = new Map();
  return (dir) => {
    const key = dir.toLowerCase();
    if (!cache.has(key)) {
      let set = new Set();
      try {
        set = new Set(fs.readdirSync(dir, { withFileTypes: true }).map((e) => e.name.toLowerCase()));
      } catch (_) {
        set = new Set();
      }
      cache.set(key, set);
    }
    return cache.get(key);
  };
}

function uniqueDst(dstPath, taken, namesIn) {
  const dir = path.dirname(dstPath);
  const names = namesIn ? namesIn(dir) : null;
  const takenKey = dstPath.toLowerCase();
  const exists = (p) => {
    const key = p.toLowerCase();
    if (taken.has(key)) return true;
    if (names) return names.has(path.basename(p).toLowerCase());
    return fs.existsSync(p);
  };
  if (!exists(dstPath)) {
    taken.add(takenKey);
    return dstPath;
  }
  const ext = path.extname(dstPath);
  const base = path.basename(dstPath, ext);
  for (let i = 2; i < 5000; i += 1) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!exists(candidate)) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
  taken.add(takenKey);
  return dstPath;
}

/**
 * A-1/A-2 dry-run 计划：生成 源路径 -> 目标路径 的完整列表，不触碰文件系统
 * @param {object} ctx {rootDir, rules, mode:'move'|'virtual'}
 */
function buildPlan({ rootDir, files, rules, mode = 'move' }) {
  const taken = new Set();
  const namesIn = makeDirNameCache();
  const ruleErrors = [];
  const validRules = [];
  (rules || []).forEach((r) => {
    const v = validateRule(r);
    if (!v.ok) {
      ruleErrors.push({ rule: r.name || '(未命名)', errors: v.errors });
      return;
    }
    validRules.push(r);
  });

  const items = (files || []).map((f) => {
    const { rule, conflicts } = pickRule(f, validRules);
    const targetName = rule ? rule.target : UNMATCHED_FOLDER;
    const matched = Boolean(rule);
    let dst = null;
    if (matched) {
      const dir = path.join(rootDir, targetName);
      dst = uniqueDst(path.join(dir, f.name), taken, namesIn);
    }
    return {
      src: f.path,
      name: f.name,
      ext: f.ext,
      size: f.size,
      mtime: f.mtime,
      dst,
      targetFolder: matched ? targetName : null,
      ruleName: rule ? rule.name : null,
      ruleId: rule ? rule.id : null,
      conflictWith: conflicts,
      opType: mode === 'move' ? 'move' : 'virtual_assign',
      status: matched ? 'pending' : 'unmatched',
      selected: matched,
    };
  });

  const summary = {
    total: items.length,
    matched: items.filter((i) => i.status === 'pending').length,
    unmatched: items.filter((i) => i.status === 'unmatched').length,
    conflicts: items.filter((i) => i.conflictWith.length).length,
    byTarget: {},
  };
  items.forEach((i) => {
    if (!i.targetFolder) return;
    summary.byTarget[i.targetFolder] = (summary.byTarget[i.targetFolder] || 0) + 1;
  });

  return { items, summary, ruleErrors };
}

async function ensureFreeSpace(dir, size) {
  if (typeof fsp.statfs !== 'function') return;
  try {
    const st = await fsp.statfs(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    // 留 8MB 余量，避免复制到一半把磁盘写满
    if (Number.isFinite(free) && free < Number(size) + 8 * 1024 * 1024) {
      const err = new Error('目标磁盘空间不足');
      err.code = 'ENOSPC';
      throw err;
    }
  } catch (e) {
    if (e && e.code === 'ENOSPC') throw e;
    // 某些文件系统不支持 statfs：不做空间预检，交给 copyFile 报错
  }
}

/**
 * 移动文件。同盘 rename 原子完成；跨盘时先复制到目标目录的临时文件，
 * fsync + 大小/哈希校验后再原子改名，最后才删源文件。
 * 任一步失败都不会留下半截目标文件，也不会覆盖已存在的目标。
 */
async function moveFile(src, dst, { expectedHash = null } = {}) {
  let st;
  try {
    st = await fsp.lstat(src);
  } catch (e) {
    throw friendlyFsError(e);
  }
  if (st.isDirectory()) {
    const err = new Error('暂不直接移动文件夹');
    err.code = 'EISDIR';
    throw err;
  }

  if (fs.existsSync(dst)) {
    const err = new Error('目标已存在，未覆盖');
    err.code = 'EEXIST';
    throw err;
  }

  try {
    await fsp.rename(src, dst);
    return { method: 'rename' };
  } catch (e) {
    if (e.code !== 'EXDEV') throw friendlyFsError(e);
  }

  // 跨盘：copy -> fsync -> verify -> rename -> unlink(src)
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await ensureFreeSpace(path.dirname(dst), st.size);
  const tmp = path.join(
    path.dirname(dst),
    `.${path.basename(dst)}.deskflow-${process.pid}-${crypto.randomBytes(4).toString('hex')}.part`
  );
  try {
    await fsp.copyFile(src, tmp, fs.constants.COPYFILE_EXCL);
    const fh = await fsp.open(tmp, 'r+');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
    const copied = await fsp.stat(tmp);
    if (copied.size !== st.size) throw new Error('复制后大小校验失败');
    if (expectedHash) {
      const got = await hashFile(tmp);
      if (got !== expectedHash) throw new Error('复制后内容校验失败');
    }
    if (fs.existsSync(dst)) throw new Error('目标已存在，未覆盖');
    await fsp.rename(tmp, dst);
    try {
      await fsp.unlink(src);
    } catch (e) {
      // 目标已完整落盘，但源文件删不掉（被占用）：把目标撤掉，保持“要么原样、要么移动完成”
      try {
        await fsp.unlink(dst);
      } catch (_) {}
      const err = new Error('原文件被占用，无法删除，本次移动已取消');
      err.code = 'EBUSY';
      // 目标删除也失败时，源和目标会同时存在；保留 preparing 让下次撤销/恢复去核对
      err.needsRecovery = fs.existsSync(dst) && fs.existsSync(src);
      throw err;
    }
    return { method: 'copy' };
  } catch (e) {
    throw friendlyFsError(e);
  } finally {
    try {
      await fsp.unlink(tmp);
    } catch (_) {}
  }
}

function journalDir(appDataDir) {
  const dir = path.join(appDataDir, 'journals');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 崩溃恢复：把上次中断留下的 preparing / rolling_back 操作落到确定状态。
 * - 移动已完成（目标在、源不在）→ done
 * - 移动未开始（源在、目标不在）→ failed
 * - 两端都在且内容一致 → 完成剩余的一步（删源或删目标），再落状态
 * - 两端内容不一致 / 两端都不在 → failed，绝不猜测、绝不覆盖
 */
async function recoverBatchOperations({ store, batchId }) {
  const ops = store.opsOfBatch(batchId).filter((o) => o.status === 'preparing' || o.status === 'rolling_back');
  let repaired = 0;
  let unresolved = 0;
  for (const op of ops) {
    try {
      if (op.status === 'preparing' && op.op_type === 'virtual_assign') {
        const m = /^category:(\d+)$/.exec(op.dst_path || '');
        const file = store.findFileByPath(op.src_path);
        const members = m ? store.membersOf(Number(m[1])) || [] : [];
        const joined = Boolean(file && members.some((x) => x.file_id === file.id));
        store.updateOperation(op.id, joined ? { status: 'done', error: null } : { status: 'failed', error: '中断时未完成分类' });
        if (joined) repaired += 1;
        else unresolved += 1;
        continue;
      }

      const dst = op.dst_path;
      const src = op.src_path;
      const srcExists = Boolean(src && fs.existsSync(src));
      const dstExists = Boolean(dst && fs.existsSync(dst));

      if (op.status === 'preparing') {
        if (dstExists && !srcExists) {
          let ok = Boolean(op.file_hash);
          if (op.file_hash) ok = (await hashFile(dst)) === op.file_hash;
          store.updateOperation(op.id, ok ? { status: 'done', error: null } : { status: 'failed', error: '中断后目标内容与记录不一致' });
          if (ok) repaired += 1;
          else unresolved += 1;
        } else if (dstExists && srcExists) {
          let same = false;
          if (op.file_hash) {
            const hs = await hashFile(src);
            const hd = await hashFile(dst);
            same = hs === hd && hd === op.file_hash;
          }
          if (same) {
            await fsp.unlink(src);
            store.updateOperation(op.id, { status: 'done', error: null });
            repaired += 1;
          } else {
            store.updateOperation(op.id, { status: 'failed', error: '源和目标同时存在且内容不一致，需人工确认' });
            unresolved += 1;
          }
        } else if (srcExists && !dstExists) {
          store.updateOperation(op.id, { status: 'failed', error: '中断时移动尚未开始，源文件仍在原处' });
          unresolved += 1;
        } else {
          store.updateOperation(op.id, { status: 'failed', error: '中断后源文件与目标文件都不存在' });
          unresolved += 1;
        }
        continue;
      }

      // rolling_back：回撤已经走到哪一步
      if (!dstExists && srcExists) {
        store.updateOperation(op.id, { status: 'rolled_back', error: null });
        repaired += 1;
      } else if (dstExists && !srcExists) {
        store.updateOperation(op.id, { status: 'done', error: '上次回撤中断，文件仍在收纳目录' });
        unresolved += 1;
      } else if (dstExists && srcExists) {
        let same = false;
        if (op.file_hash) {
          const hs = await hashFile(src);
          const hd = await hashFile(dst);
          same = hs === hd && hd === op.file_hash;
        }
        if (same) {
          await fsp.unlink(dst);
          store.updateOperation(op.id, { status: 'rolled_back', error: null });
          repaired += 1;
        } else {
          store.updateOperation(op.id, { status: 'failed', error: '回撤中断，源和目标同时存在且内容不一致' });
          unresolved += 1;
        }
      } else {
        store.updateOperation(op.id, { status: 'failed', error: '回撤中断，源文件和目标文件都不存在' });
        unresolved += 1;
      }
    } catch (e) {
      store.updateOperation(op.id, { status: 'failed', error: friendlyFsError(e).message });
      unresolved += 1;
    }
  }
  if (ops.length) store.flush();
  return { checked: ops.length, repaired, unresolved };
}

/**
 * A-1/A-3 执行：先把每一条 operation 以 preparing 状态落盘，再动文件。
 * 这样即使进程在移动后、写 done 前退出，也能在回撤时根据源/目标状态恢复。
 */
async function executePlan({ store, appDataDir, batchId, items, rootDir, mode, onProgress }) {
  const batch = store.getBatch(batchId);
  if (!batch) throw new Error('批次不存在：' + batchId);
  const selected = (items || []).filter((i) => i.selected !== false && i.status !== 'unmatched');
  store.updateBatch(batchId, { status: 'executing' });

  const results = [];
  let done = 0;
  let skipped = 0;
  let failed = 0;
  let processed = 0;
  const t0 = Date.now();
  const report = (result) => {
    results.push(result);
    processed += 1;
    if (typeof onProgress === 'function') onProgress({ current: processed, total: selected.length, item: result });
  };

  // 预检 + 预先写入操作意图：所有 hash 算完、operations 落盘后才开始移动
  const work = [];
  for (const item of selected) {
    try {
      if (!fs.existsSync(item.src)) throw new Error('源文件不存在');
      const hash = await hashFile(item.src);
      const op = store.addOperation({
        batch_id: batchId,
        src_path: item.src,
        dst_path: mode === 'virtual' ? 'category:pending' : item.dst,
        op_type: mode === 'virtual' ? 'virtual_assign' : 'move',
        file_hash: hash,
        status: 'preparing',
        error: null,
      });
      work.push({ item, op, hash });
    } catch (e) {
      const msg = friendlyFsError(e).message;
      failed += 1;
      store.addOperation({
        batch_id: batchId,
        src_path: item.src,
        dst_path: mode === 'virtual' ? 'category:pending' : item.dst,
        op_type: mode === 'virtual' ? 'virtual_assign' : 'move',
        file_hash: null,
        status: 'failed',
        error: msg,
      });
      report({ src: item.src, dst: item.dst, status: 'failed', error: msg });
    }
  }
  // 动文件之前必须等操作意图真正落盘：崩在这里，撤销时才能凭 operations 核对源/目标
  await store.flush();

  for (const { item, op, hash } of work) {
    try {
      if (mode === 'virtual') {
        const categoryName = item.targetFolder || UNMATCHED_FOLDER;
        let cat = store.listCategories().find((c) => c.name === categoryName && !c.parent_id);
        if (!cat) cat = store.createCategory(categoryName, null);
        const fileRow = store.upsertFile({
          path: item.src,
          name: item.name,
          ext: item.ext,
          size: item.size,
          mtime: item.mtime,
          blake3: hash,
          source_type: 'normal',
        });
        // 先把分类 id 落到 operation，再写成员关系：崩溃后能判断 membership 是否已完成
        store.updateOperation(op.id, { dst_path: 'category:' + cat.id });
        // 顺序仍保证：先在内存里定好分类，再写成员关系；每 20 条合并落盘一次，
        // 不再为每个文件重写整库（原先 N 个文件 = N 次全量 JSON 写）。
        store.addMember(cat.id, fileRow.id);
        store.updateOperation(op.id, { status: 'done', error: null });
        done += 1;
        if (done % 20 === 0) await store.flush();
        report({ src: item.src, status: 'done', opType: 'virtual_assign', category: categoryName });
      } else {
        if (fs.existsSync(item.dst)) throw new Error('目标已存在，未覆盖');
        await fsp.mkdir(path.dirname(item.dst), { recursive: true });
        await moveFile(item.src, item.dst, { expectedHash: hash });
        store.updateOperation(op.id, { status: 'done', error: null });
        try {
          const existing = store.findFileByPath(item.src);
          if (existing) store.updateFilePath(existing.id, item.dst);
          else
            store.upsertFile({
              path: item.dst,
              name: path.basename(item.dst),
              ext: extOf(item.dst),
              size: item.size,
              mtime: item.mtime,
              blake3: hash,
              source_type: 'normal',
            });
        } catch (_) {
          // 文件已经安全移动；索引更新失败不影响回撤，下一次扫描会修复
        }
        done += 1;
        report({ src: item.src, dst: item.dst, status: 'done', opType: 'move' });
      }
    } catch (e) {
      const msg = friendlyFsError(e).message;
      if (e && (e.code === 'EEXIST' || /目标已存在/.test(msg))) {
        skipped += 1;
        store.updateOperation(op.id, { status: 'skipped', error: msg });
        report({ src: item.src, dst: item.dst, status: 'skipped', error: msg });
      } else {
        failed += 1;
        if (e && e.needsRecovery) {
          // 源和目标可能同时存在：保留 preparing，撤销时由 recoverBatchOperations 核对后收尾
          store.updateOperation(op.id, { status: 'preparing', error: msg });
        } else {
          store.updateOperation(op.id, { status: 'failed', error: msg });
        }
        report({ src: item.src, dst: item.dst, status: 'failed', error: msg });
      }
    }
  }

  const summary = { total: selected.length, done, skipped, failed, durationMs: Date.now() - t0 };
  const status = failed === 0 ? 'completed' : done === 0 ? 'failed' : 'partial';
  store.updateBatch(batchId, { status, summary: JSON.stringify(summary) });
  await store.flush();

  // JSON 批次日志（PRD A-3：每次执行生成 JSON 批次）
  try {
    const journal = {
      batch: store.getBatch(batchId),
      operations: store.opsOfBatch(batchId),
      results,
      created_at: Date.now(),
    };
    await fsp.writeFile(path.join(journalDir(appDataDir), `${batchId}.json`), JSON.stringify(journal, null, 2), 'utf8');
  } catch (_) {}

  return { batchId, status, summary, results };
}

/**
 * A-3 回撤：按 id DESC 逆序，哈希比对，绝不覆盖用户修改
 */
async function rollbackBatch({ store, batchId, onProgress }) {
  const batch = store.getBatch(batchId);
  if (!batch) throw new Error('批次不存在');
  // 先把上次中断留下的 preparing / rolling_back 处理掉
  await recoverBatchOperations({ store, batchId });
  const ops = store
    .opsOfBatch(batchId)
    .filter((o) => o.status === 'done')
    .sort((a, b) => b.id - a.id);

  let restored = 0;
  const skipped = [];
  const failed = [];
  const snapshot = (() => {
    try {
      return JSON.parse(batch.rule_snapshot || '{}');
    } catch (_) {
      return {};
    }
  })();

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    try {
      if (op.op_type === 'virtual_assign') {
        const m = /^category:(\d+)$/.exec(op.dst_path || '');
        const catId = m ? Number(m[1]) : null;
        const fileRow = store.findFileByPath(op.src_path);
        if (catId && fileRow) store.removeMember(catId, fileRow.id);
        store.updateOperation(op.id, { status: 'rolled_back', error: null });
        restored += 1;
        continue;
      }

      const dst = op.dst_path;
      const src = op.src_path;
      if (!dst || !fs.existsSync(dst)) {
        skipped.push({ path: src, reason: '目标文件不存在，跳过' });
        store.updateOperation(op.id, { status: 'skipped', error: '目标文件不存在' });
        continue;
      }
      const currentHash = await hashFile(dst);
      if (op.file_hash && currentHash !== op.file_hash) {
        skipped.push({ path: dst, reason: '文件已变更，跳过（不覆盖你的修改）' });
        store.updateOperation(op.id, { status: 'skipped', error: '文件已变更' });
        continue;
      }
      if (fs.existsSync(src)) {
        skipped.push({ path: src, reason: '原位置已存在同名文件，跳过（不覆盖）' });
        store.updateOperation(op.id, { status: 'skipped', error: '原位置已存在同名文件' });
        continue;
      }

      store.updateOperation(op.id, { status: 'rolling_back' });
      await store.flush();
      await fsp.mkdir(path.dirname(src), { recursive: true });
      await moveFile(dst, src, { expectedHash: op.file_hash || currentHash });
      store.updateOperation(op.id, { status: 'rolled_back' });
      await store.flush();
      const row = store.findFileByPath(dst);
      if (row) store.updateFilePath(row.id, src);
      restored += 1;
    } catch (e) {
      const msg = friendlyFsError(e).message;
      // 副本已回到原位、只是后续步骤报错：按已回撤处理，不制造“文件回去了但记录失败”的假象
      if (fs.existsSync(op.src_path) && !fs.existsSync(op.dst_path)) {
        store.updateOperation(op.id, { status: 'rolled_back', error: msg });
        restored += 1;
      } else {
        failed.push({ path: op.src_path, reason: msg });
        store.updateOperation(op.id, { status: 'failed', error: msg });
      }
    }
    if (typeof onProgress === 'function') onProgress({ current: i + 1, total: ops.length });
  }

  // 固化批次回撤后恢复虚拟分类关系（PRD A-4：从固化批次 rule_snapshot 还原）
  if (snapshot.solidify && snapshot.virtualMembersBefore) {
    store.restoreMembers(snapshot.virtualMembersBefore);
  }

  const status = skipped.length === 0 && failed.length === 0 ? 'rolled_back' : 'partially_rolled_back';
  store.updateBatch(batchId, {
    status,
    summary: JSON.stringify({ restored, skipped: skipped.length, failed: failed.length }),
  });
  await store.flush();
  return { batchId, status, restored, skipped, failed };
}

/**
 * A-4 固化：按分类层级建真实文件夹并移动，生成新的 move 批次
 */
async function solidifyCategory({ store, appDataDir, categoryId, rootDir, onProgress }) {
  const cat = store.getCategory(categoryId);
  if (!cat) throw new Error('分类不存在');
  const parts = store.categoryPath(categoryId);
  const members = store.membersOf(categoryId);
  if (!members.length) return { batchId: null, moved: 0, message: '该分类没有文件' };

  const items = [];
  const taken = new Set();
  const namesIn = makeDirNameCache();
  members.forEach((f) => {
    const dir = path.join(rootDir, ...parts);
    items.push({
      src: f.path,
      name: f.name,
      ext: f.ext,
      size: f.size,
      mtime: f.mtime,
      dst: uniqueDst(path.join(dir, f.name), taken, namesIn),
      targetFolder: parts.join('/'),
      selected: true,
      status: 'pending',
    });
  });

  const batch = store.createBatch({
    mode: 'move',
    ruleSnapshot: {
      solidify: true,
      categoryId,
      categoryPath: parts,
      virtualMembersBefore: store.snapshotMembers(),
      rules: [],
    },
  });
  const res = await executePlan({
    store,
    appDataDir,
    batchId: batch.id,
    items,
    rootDir,
    mode: 'move',
    onProgress,
  });
  // 固化后虚拟分类关系保留（PRD A-4）
  return Object.assign({ batchId: batch.id }, res);
}

/**
 * A-4 虚拟分类：把文件加入分类，只写 virtual_members + virtual_assign 操作
 */
async function assignVirtual({ store, appDataDir, files, categoryName }) {
  let cat = store.listCategories().find((c) => c.name === categoryName && !c.parent_id);
  if (!cat) cat = store.createCategory(categoryName, null);
  const batch = store.createBatch({ mode: 'virtual', ruleSnapshot: { virtualMembersBefore: store.snapshotMembers(), categoryName } });
  const items = files.map((f) => ({
    src: f.path,
    name: f.name,
    ext: f.ext,
    size: f.size,
    mtime: f.mtime,
    dst: categoryName,
    targetFolder: categoryName,
    selected: true,
    status: 'pending',
  }));
  const res = await executePlan({ store, appDataDir, batchId: batch.id, items, rootDir: '', mode: 'virtual' });
  return Object.assign({ batchId: batch.id, category: cat }, res);
}

/**
 * 桌面上哪些东西整理会搬走、哪些必须留在原位。
 * 留下原位的有三类：文件夹、临时文件、快捷方式（KEEP_EXTS）。
 * 其中快捷方式最要紧——它只存在于原生图标列表里，图标一旦被收起，
 * 桌面层必须自己把它画出来，否则用户看到的就是"整理完快捷方式不见了"。
 */
const DESK_IGNORED_NAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store', '$recycle.bin', 'system volume information']);
const TRANSIENT_EXTS = new Set(['tmp', 'part', 'crdownload']);

function classifyDesktopEntries(dir, entries, { rootDir = '', legacyDir = '' } = {}) {
  const skipKeys = [rootDir, legacyDir].filter(Boolean).map((p) => path.resolve(p).toLowerCase());
  const inSkip = (p) => {
    const key = path.resolve(p).toLowerCase();
    return skipKeys.some((s) => key === s || key.startsWith(s + path.sep));
  };
  const files = [];
  const folders = [];
  const transient = [];
  (entries || []).forEach((e) => {
    const name = e && e.name;
    if (!name || name.startsWith('.')) return;
    if (DESK_IGNORED_NAMES.has(name.toLowerCase())) return;
    const full = path.join(dir || '', name);
    if (inSkip(full)) return; // 收纳目录自身不上桌面
    const isDir = typeof e.isDirectory === 'function' ? e.isDirectory() : Boolean(e.isDirectory);
    if (isDir) {
      folders.push({ name, path: full });
      return;
    }
    const ext = extOf(name);
    if (TRANSIENT_EXTS.has(ext)) {
      transient.push({ name, path: full, ext });
      return;
    }
    files.push({ name, path: full, ext, shortcut: KEEP_EXTS.has(ext) });
  });
  const byName = (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN');
  files.sort(byName);
  folders.sort(byName);
  transient.sort(byName);
  return { files, folders, transient };
}

/**
 * A-6 重复候选：先按大小预过滤，再算 BLAKE3；只报告不删除
 */
async function findDuplicates({ store, root, depth = 2, onProgress }) {
  const scan = await scanDirectory(root, { depth });
  const bySize = new Map();
  scan.files.forEach((f) => {
    if (!f.size) return;
    const key = String(f.size);
    if (!bySize.has(key)) bySize.set(key, []);
    bySize.get(key).push(f);
  });
  const candidates = [];
  bySize.forEach((list) => {
    if (list.length > 1) candidates.push(...list);
  });
  const byHash = new Map();
  for (let i = 0; i < candidates.length; i += 1) {
    const f = candidates[i];
    try {
      const h = await hashFile(f.path);
      if (!byHash.has(h)) byHash.set(h, []);
      byHash.get(h).push(f);
    } catch (_) {}
    if (typeof onProgress === 'function') onProgress({ current: i + 1, total: candidates.length });
  }
  const groups = [];
  byHash.forEach((list, hash) => {
    if (list.length > 1) {
      groups.push({
        hash,
        size: list[0].size,
        files: list.map((f) => ({ path: f.path, name: f.name, mtime: f.mtime })),
        wasted: list[0].size * (list.length - 1),
      });
    }
  });
  groups.sort((a, b) => b.wasted - a.wasted);
  return { scanned: scan.files.length, groups, durationMs: scan.durationMs };
}

module.exports = {
  scanDirectory,
  buildPlan,
  executePlan,
  rollbackBatch,
  recoverBatchOperations,
  solidifyCategory,
  assignVirtual,
  findDuplicates,
  classifyDesktopEntries,
  moveFile,
  uniqueDst,
  UNMATCHED_FOLDER,
};
