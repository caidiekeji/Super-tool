'use strict';
/**
 * 规则引擎（PRD A-2）
 * - 条件：扩展名 / 文件名正则 / 修改时间范围 / 大小范围
 * - 匹配模式：All（全部满足）/ Any（任一满足）
 * - 冲突裁决：命中多条规则时，**条件数量更多者优先**；数量相同按规则列表顺序
 * - 非法正则：validate 阶段返回 Result，不抛异常、不崩溃
 */

const CONDITION_TYPES = ['ext', 'nameRegex', 'mtime', 'size'];
const UNMATCHED_FOLDER = '其他';

const EXT_GROUPS = {
  图片: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic', 'avif', 'ico', 'tif', 'tiff', 'psd'],
  文档: ['doc', 'docx', 'pdf', 'txt', 'md', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'rtf', 'odt', 'epub'],
  视频: ['mp4', 'mov', 'mkv', 'avi', 'wmv', 'flv', 'webm', 'm4v', 'ts'],
  音频: ['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'wma', 'ape'],
  压缩包: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'],
  安装包: ['exe', 'msi', 'msix', 'appx', 'dmg', 'pkg', 'deb', 'rpm'],
  快捷方式: ['lnk', 'url', 'website', 'appref-ms'],
  代码: ['js', 'mjs', 'cjs', 'ts', 'tsx', 'json', 'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'html', 'css', 'sh', 'yml', 'yaml', 'toml', 'sql'],
};

// 桌面快捷方式一律不参与整理：它们指向的是程序或网页，
// 挪走就等于把桌面图标收了，用户找不到东西。
// .appref-ms 是 ClickOnce 快捷方式（Teams / 旧版 Office 常见），同属这一类。
const KEEP_EXTS = new Set(['lnk', 'url', 'website', 'appref-ms']);

let rid = 0;
function newRuleId() {
  rid += 1;
  return 'R' + Date.now().toString(36) + rid;
}

function defaultRules() {
  // 不再默认生成「快捷方式归档」；老配置里已有的 D 系列规则会在 pickRule 里被跳过
  const list = Object.keys(EXT_GROUPS).filter((name) => name !== '快捷方式').map((name, i) => ({
    id: 'D' + i,
    name: name + '归档',
    enabled: true,
    matchMode: 'all',
    conditions: [{ type: 'ext', values: EXT_GROUPS[name].slice() }],
    target: name,
  }));
  // 兜底桶：未知扩展名、无扩展名、.fig/.dwg/.torrent 等全部进「其他」，
  // 避免桌面整理完还剩一堆“未命中”文件。
  list.push({
    id: 'Dother',
    name: '其他归档',
    enabled: true,
    matchMode: 'all',
    fallback: true,
    conditions: [{ type: 'nameRegex', pattern: '.*' }],
    target: '其他',
  });
  return list;
}

function normalizeExt(v) {
  return String(v || '')
    .trim()
    .replace(/^\./, '')
    .replace(/^\*\.?/, '')
    .toLowerCase();
}

/** 校验单条规则，返回 {ok, errors:[{field,message}]}，不抛异常 */
function validateRule(rule) {
  const errors = [];
  if (!rule || typeof rule !== 'object') return { ok: false, errors: [{ field: 'rule', message: '规则为空' }] };
  if (!rule.name || !String(rule.name).trim()) errors.push({ field: 'name', message: '规则名不能为空' });
  if (!rule.target || !String(rule.target).trim()) errors.push({ field: 'target', message: '目标文件夹不能为空' });
  if (['.', '..'].includes(String(rule.target || '').trim())) {
    errors.push({ field: 'target', message: '目标文件夹不能是 . 或 ..' });
  }
  if (/[\\/:*?"<>|]/.test(String(rule.target || ''))) errors.push({ field: 'target', message: '目标文件夹名不能包含 \\ / : * ? " < > |' });
  if (!Array.isArray(rule.conditions) || rule.conditions.length === 0) {
    errors.push({ field: 'conditions', message: '至少需要一个条件' });
  } else {
    rule.conditions.forEach((c, idx) => {
      if (!CONDITION_TYPES.includes(c.type)) {
        errors.push({ field: `conditions[${idx}]`, message: '未知的条件类型：' + c.type });
        return;
      }
      if (c.type === 'ext') {
        const values = (c.values || []).map(normalizeExt).filter(Boolean);
        if (!values.length) errors.push({ field: `conditions[${idx}]`, message: '扩展名列表不能为空' });
      }
      if (c.type === 'nameRegex') {
        try {
          new RegExp(String(c.pattern || ''), 'i');
        } catch (e) {
          errors.push({ field: `conditions[${idx}]`, message: '非法正则：' + e.message });
        }
      }
      if (c.type === 'size') {
        const min = Number(c.min || 0);
        const max = Number(c.max || 0);
        if (min < 0 || max < 0) errors.push({ field: `conditions[${idx}]`, message: '大小不能为负' });
        if (max > 0 && min > max) errors.push({ field: `conditions[${idx}]`, message: '最小大小不能大于最大大小' });
      }
      if (c.type === 'mtime') {
        const from = Number(c.from || 0);
        const to = Number(c.to || 0);
        if (from && to && from > to) errors.push({ field: `conditions[${idx}]`, message: '起始时间不能晚于结束时间' });
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

function evaluateCondition(cond, file) {
  switch (cond.type) {
    case 'ext': {
      const values = (cond.values || []).map(normalizeExt);
      const ext = normalizeExt(file.ext);
      return values.includes(ext);
    }
    case 'nameRegex': {
      try {
        return new RegExp(String(cond.pattern || ''), 'i').test(file.name);
      } catch (_) {
        return false; // 非法正则绝不崩溃，仅不匹配
      }
    }
    case 'mtime': {
      const from = Number(cond.from || 0);
      const to = Number(cond.to || 0);
      if (from && file.mtime < from) return false;
      if (to && file.mtime > to) return false;
      return true;
    }
    case 'size': {
      const min = Number(cond.min || 0);
      const max = Number(cond.max || 0);
      if (min && file.size < min) return false;
      if (max && file.size > max) return false;
      return true;
    }
    default:
      return false;
  }
}

function ruleMatches(rule, file) {
  if (!rule.enabled) return false;
  const conds = rule.conditions || [];
  if (!conds.length) return false;
  if (rule.matchMode === 'any') return conds.some((c) => evaluateCondition(c, file));
  return conds.every((c) => evaluateCondition(c, file));
}

/**
 * 为一组文件计算归属规则
 * @returns {{rule:object|null, conflicts:string[]}}
 */
function pickRule(file, rules) {
  const matched = [];
  rules.forEach((rule, index) => {
    if (!rule || rule.__invalid) return;
    if (ruleMatches(rule, file)) matched.push({ rule, index });
  });
  if (!matched.length) return { rule: null, conflicts: [] };
  matched.sort((a, b) => {
    const ca = (a.rule.conditions || []).length;
    const cb = (b.rule.conditions || []).length;
    if (cb !== ca) return cb - ca; // 条件更多者优先
    return a.index - b.index; // 同数量按列表顺序
  });
  let winner = matched[0].rule;
  // 快捷方式一律留在桌面上，不管命中的是兜底规则、内置 D 系列，还是用户自建规则。
  // 之前只拦了「兜底 + 内置」，用户自定义规则一旦匹配到 lnk，照样会把桌面图标搬走。
  if (winner && KEEP_EXTS.has(normalizeExt(file.ext))) {
    return { rule: null, conflicts: [], skipped: 'shortcut' };
  }
  // 兜底规则只负责接住没命中任何具体规则的文件，不应在 UI 上显示成“冲突”
  const conflicts = matched.slice(1).filter((m) => !m.rule.fallback).map((m) => m.rule.name);
  return { rule: winner, conflicts };
}

module.exports = {
  EXT_GROUPS,
  KEEP_EXTS,
  CONDITION_TYPES,
  UNMATCHED_FOLDER,
  defaultRules,
  validateRule,
  evaluateCondition,
  ruleMatches,
  pickRule,
  newRuleId,
  normalizeExt,
};
