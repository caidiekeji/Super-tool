#!/usr/bin/env python3
"""从前端期望 + 后端源码生成 mock.json。

取值来源两处：
  1) 扫 src/*.rs 里每个 #[tauri::command] 的 json! 顶层 key（含一层委托），
     按 key 名字猜一个合理空值（数组/数字/字符串/布尔）；
  2) PATCH 里手工写死的几个复杂嵌套结构（diagnose / app_info / memo 等），
     这些靠猜必错，必须照真实返回写。
生成结果给 ui-tests/run.mjs 注入 __TAURI_INTERNALS__.invoke 用。
"""
import re, glob, json, os

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '..', 'src')

def keysof(body):
    keys = set()
    for jm in re.finditer(r'json!\(\s*\{', body):
        i = jm.end() - 1; d = 0; j = i
        while j < len(body):
            if body[j] == '{': d += 1
            elif body[j] == '}':
                d -= 1
                if d == 0: break
            j += 1
        obj = body[i+1:j]
        depth = 0; cur = ''; parts = []
        for ch in obj:
            if ch in '({[': depth += 1
            elif ch in ')}]': depth -= 1
            if depth == 0 and ch == ',':
                parts.append(cur); cur = ''; continue
            cur += ch
        if cur.strip(): parts.append(cur)
        for p in parts:
            m = re.match(r'\s*"([\w:]+)"\s*:', p)
            if m: keys.add(m.group(1))
    return keys

def allfuncs(src):
    out = {}
    for m in re.finditer(r'(?:pub\s+)?fn\s+(\w+)\s*\(', src):
        name = m.group(1); j = m.end() - 1; depth = 0
        while j < len(src):
            if src[j] == '(': depth += 1
            elif src[j] == ')':
                depth -= 1
                if depth == 0: j += 1; break
            j += 1
        k = src.find('{', j)
        if k < 0: continue
        d = 0; e = k
        while e < len(src):
            if src[e] == '{': d += 1
            elif src[e] == '}':
                d -= 1
                if d == 0: break
            e += 1
        out.setdefault(name, '')
        out[name] += src[k:e+1]
    return out

cmd, every = {}, {}
for f in glob.glob(os.path.join(SRC, '*.rs')):
    src = open(f).read()
    fs = allfuncs(src)
    for n, b in fs.items():
        every.setdefault(n, ''); every[n] += b
    for m in re.finditer(r'#\[tauri::command[^\]]*\]', src):
        seg = src[m.end():m.end() + 400]
        fm = re.match(r'\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(', seg)
        if fm: cmd[fm.group(1)] = fs.get(fm.group(1), '')

def resolve(n, depth=0):
    if depth > 3: return set()
    b = cmd.get(n) or every.get(n, '')
    ks = keysof(b)
    if ks: return ks
    out = set()
    for mm in re.finditer(r'(\w+)::(\w+)\(', b):
        out |= resolve(mm.group(2), depth + 1)
    return out

ARR = ('items', 'list', 'shots', 'recordings', 'groups', 'batches', 'categories', 'results',
       'windows', 'entries', 'rows', 'files', 'layers', 'clips', 'boards', 'reminders',
       'hotkeys', 'screens', 'sources', 'actions', 'members', 'tags', 'ids', 'scripts')
NUM = ('count', 'total', 'size', 'ms', 'percent', 'width', 'height', 'x', 'y', 'dx', 'dy',
       'dpr', 'scale', 'removed', 'added', 'bytes', 'duration', 'fps', 'frames', 'n', 'len',
       'index', 'limit', 'tookMs', 'pending', 'scanned')
STR = ('path', 'file', 'dir', 'name', 'msg', 'message', 'accel', 'requested', 'fallback',
       'reason', 'mode', 'label', 'title', 'text', 'id', 'url', 'thumb', 'key', 'status',
       'type', 'version', 'current', 'latest', 'note', 'error', 'ext', 'mime', 'sha', 'code')
BOOL = ('ok', 'supported', 'enabled', 'registered', 'installed', 'maximized', 'hidden',
        'through', 'paused', 'recording', 'exists', 'writable', 'hasUpdate', 'checking',
        'native', 'changed', 'done', 'selected', 'missing', 'isDir', 'fallbacked')

def val(k):
    kl = k.lower()
    if kl in BOOL or kl.startswith('is') or kl.startswith('has'): return True
    for a in ARR:
        if kl == a or kl.endswith(a): return []
    for n in NUM:
        if kl == n or kl.endswith(n): return 0
    for s in STR:
        if kl == s or kl.endswith(s): return ''
    return {}

mock = {}
for n in cmd:
    d = {"ok": True}
    for k in resolve(n):
        if k != 'ok': d[k] = val(k)
    mock[n] = d

# 复杂嵌套结构必须照真实返回写（靠猜必错）
mock.update({
 'app_info': {"ok": True, "version": "0.9.6", "runtime": "tauri", "dataDir": "/d",
   "paths": {"appData": "/d", "journals": "/d/journals", "pictures": "/d/pictures", "records": "/d/records"},
   "config": {}, "stats": {"files": 0, "ocrIndexed": 0, "shots": 0, "clips": 0,
   "recordings": 0, "batches": 0, "categories": 0}, "update": {"checking": False}},
 'config_get': {"ok": True, "config": {}},
 'cat_list': {"ok": True, "categories": []},
 'get_hotkeys': {"ok": True, "hotkeys": [], "status": {}},
 'org_batches': {"ok": True, "batches": []},
 'board_list': {"ok": True, "boards": []},
 'board_entries': {"ok": True, "entries": []},
 'memo_list': {"ok": True, "items": [], "pending": 0},
 'clip_list': {"ok": True, "items": []},
 'file_search': {"ok": True, "results": [], "tookMs": 0},
 'org_dupes': {"ok": True, "groups": [], "scanned": 0},
 'org_plan': {"ok": True, "items": [], "summary": {"total": 0, "matched": 0, "unmatched": 0, "conflicts": 0, "byTarget": {}}, "ruleErrors": []},
 'org_scan': {"ok": True, "items": [], "scanned": 0},
 'desk_plan': {"ok": True, "items": [], "scanned": 0},
 'shot_list': {"ok": True, "items": [], "shots": []},
 'rec_list': {"ok": True, "recordings": [], "items": []},
 'diagnose': {"ok": True, "dataDir": "/d", "dataWritable": True,
   "paths": {"appData": "/d", "journals": "/d/journals", "pictures": "/d/pictures", "records": "/d/records",
             "shots": "/d/shots", "clips": "/d/clips", "tmp": "/d/tmp"},
   "writable": {"/d": True}, "media": {"mp4": True, "webm": False},
   "capture": {"ok": True, "ms": 120, "screens": 1, "error": None},
   "screens": [{"id": 0, "x": 0, "y": 0, "width": 2880, "height": 1800, "scale": 1.75, "primary": True}],
   "screenSources": [{"id": "screen:0", "name": "显示器 1", "thumb": ""}],
   "windowSources": [], "hotkeys": [{"accel": "Alt+A", "registered": True}],
   "compress": {"ok": False, "bin": None, "error": "未找到 ffmpeg"},
   "boot": None,
   "versions": {"app": "0.9.6", "runtime": "tauri", "webview": "test", "os": "Windows 10"}},
})

out = os.path.join(HERE, 'mock.json')
json.dump(mock, open(out, 'w'), ensure_ascii=False, indent=1)
print(f'mock.json: {len(mock)} 条命令')
