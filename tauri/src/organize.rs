//! 桌面整理：规则引擎 / 扫描 / 计划 / 执行 / 回滚 / 查重 / 分类 / 搜索。
//! 字段契约对齐 Electron 版 organizer.js + rules.js，前端零改动即可复用。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Instant;

const UNMATCHED_FOLDER: &str = "其他";
const KEEP_EXTS: &[&str] = &["lnk", "url", "website"];
const SKIP_DIRS: &[&str] = &["$RECYCLE.BIN", "System Volume Information", "node_modules", ".git", ".svn"];
const MAX_FILES: usize = 20000;

/* ------------------------------ 基础工具 ------------------------------ */

pub fn ext_of(name: &str) -> String {
    Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

fn mtime_ms(md: &std::fs::Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn norm_ext(v: &str) -> String {
    let s = v.trim();
    let s = s.trim_start_matches('.').trim_start_matches("*.");
    s.to_lowercase()
}

fn ext_groups() -> Vec<(&'static str, Vec<&'static str>)> {
    vec![
        ("图片", vec!["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg", "heic", "avif", "ico", "tif", "tiff", "psd"]),
        ("文档", vec!["doc", "docx", "pdf", "txt", "md", "xls", "xlsx", "ppt", "pptx", "csv", "rtf", "odt", "epub"]),
        ("视频", vec!["mp4", "mov", "mkv", "avi", "wmv", "flv", "webm", "m4v", "ts"]),
        ("音频", vec!["mp3", "wav", "flac", "aac", "m4a", "ogg", "wma", "ape"]),
        ("压缩包", vec!["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "iso"]),
        ("安装包", vec!["exe", "msi", "msix", "appx", "dmg", "pkg", "deb", "rpm"]),
        ("代码", vec!["js", "mjs", "cjs", "ts", "tsx", "json", "py", "rs", "go", "java", "c", "h", "cpp", "html", "css", "sh", "yml", "yaml", "toml", "sql"]),
    ]
}

pub fn default_rules() -> Value {
    let mut list: Vec<Value> = ext_groups()
        .into_iter()
        .enumerate()
        .map(|(i, (name, exts))| {
            json!({
                "id": format!("D{i}"),
                "name": format!("{name}归档"),
                "enabled": true,
                "matchMode": "all",
                "conditions": [{ "type": "ext", "values": exts }],
                "target": name,
            })
        })
        .collect();
    // 兜底桶：未知扩展名 / 无扩展名一律进「其他」，不留在桌面
    list.push(json!({
        "id": "Dother",
        "name": "其他归档",
        "enabled": true,
        "matchMode": "all",
        "fallback": true,
        "conditions": [{ "type": "nameRegex", "pattern": ".*" }],
        "target": UNMATCHED_FOLDER,
    }));
    Value::Array(list)
}

/* ------------------------------ 规则编译 ------------------------------ */

enum Cond {
    Ext(Vec<String>),
    Re(regex::Regex),
    Mtime(i64, i64),
    Size(u64, u64),
}

struct Rule {
    id: String,
    name: String,
    target: String,
    enabled: bool,
    fallback: bool,
    any: bool,
    conds: Vec<Cond>,
}

fn compile_rules(v: &Value) -> (Vec<Rule>, Vec<Value>) {
    let mut out = Vec::new();
    let mut errors = Vec::new();
    let arr = v.as_array().cloned().unwrap_or_default();
    for r in arr {
        let name = r.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let target = r.get("target").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let mut errs: Vec<Value> = Vec::new();
        if name.trim().is_empty() {
            errs.push(json!({ "field": "name", "message": "规则名不能为空" }));
        }
        if target.trim().is_empty() {
            errs.push(json!({ "field": "target", "message": "目标文件夹不能为空" }));
        }
        if target.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
            errs.push(json!({ "field": "target", "message": "目标文件夹名不能包含 \\ / : * ? \" < > |" }));
        }
        let mut conds = Vec::new();
        for (i, c) in r.get("conditions").and_then(|x| x.as_array()).cloned().unwrap_or_default().iter().enumerate() {
            match c.get("type").and_then(|x| x.as_str()).unwrap_or("") {
                "ext" => {
                    let vals: Vec<String> = c
                        .get("values")
                        .and_then(|x| x.as_array())
                        .map(|a| a.iter().filter_map(|s| s.as_str()).map(norm_ext).filter(|s| !s.is_empty()).collect())
                        .unwrap_or_default();
                    if vals.is_empty() {
                        errs.push(json!({ "field": format!("conditions[{i}]"), "message": "扩展名列表不能为空" }));
                    }
                    conds.push(Cond::Ext(vals));
                }
                "nameRegex" => {
                    let p = c.get("pattern").and_then(|x| x.as_str()).unwrap_or("");
                    match regex::RegexBuilder::new(p).case_insensitive(true).build() {
                        Ok(re) => conds.push(Cond::Re(re)),
                        Err(e) => errs.push(json!({ "field": format!("conditions[{i}]"), "message": format!("非法正则：{e}") })),
                    }
                }
                "mtime" => {
                    let from = c.get("from").and_then(|x| x.as_i64()).unwrap_or(0);
                    let to = c.get("to").and_then(|x| x.as_i64()).unwrap_or(0);
                    if from > 0 && to > 0 && from > to {
                        errs.push(json!({ "field": format!("conditions[{i}]"), "message": "起始时间不能晚于结束时间" }));
                    }
                    conds.push(Cond::Mtime(from, to));
                }
                "size" => {
                    let min = c.get("min").and_then(|x| x.as_u64()).unwrap_or(0);
                    let max = c.get("max").and_then(|x| x.as_u64()).unwrap_or(0);
                    if max > 0 && min > max {
                        errs.push(json!({ "field": format!("conditions[{i}]"), "message": "最小大小不能大于最大大小" }));
                    }
                    conds.push(Cond::Size(min, max));
                }
                other => errs.push(json!({ "field": format!("conditions[{i}]"), "message": format!("未知的条件类型：{other}") })),
            }
        }
        if conds.is_empty() {
            errs.push(json!({ "field": "conditions", "message": "至少需要一个条件" }));
        }
        if !errs.is_empty() {
            errors.push(json!({ "rule": if name.is_empty() { "(未命名)".to_string() } else { name.clone() }, "errors": errs }));
            continue;
        }
        out.push(Rule {
            id: r.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            name,
            target,
            enabled: r.get("enabled").and_then(|x| x.as_bool()).unwrap_or(true),
            fallback: r.get("fallback").and_then(|x| x.as_bool()).unwrap_or(false),
            any: r.get("matchMode").and_then(|x| x.as_str()) == Some("any"),
            conds,
        });
    }
    (out, errors)
}

fn cond_hit(c: &Cond, name: &str, ext: &str, size: u64, mtime: i64) -> bool {
    match c {
        Cond::Ext(v) => v.iter().any(|x| x == ext),
        Cond::Re(re) => re.is_match(name),
        Cond::Mtime(from, to) => (*from == 0 || mtime >= *from) && (*to == 0 || mtime <= *to),
        Cond::Size(min, max) => (*min == 0 || size >= *min) && (*max == 0 || size <= *max),
    }
}

fn rule_hit(r: &Rule, name: &str, ext: &str, size: u64, mtime: i64) -> bool {
    if !r.enabled || r.conds.is_empty() {
        return false;
    }
    if r.any {
        r.conds.iter().any(|c| cond_hit(c, name, ext, size, mtime))
    } else {
        r.conds.iter().all(|c| cond_hit(c, name, ext, size, mtime))
    }
}

/// 条件更多者优先，同数量按列表顺序；快捷方式不被兜底规则收走
fn pick_rule<'a>(rules: &'a [Rule], name: &str, ext: &str, size: u64, mtime: i64) -> (Option<&'a Rule>, Vec<String>) {
    let mut hit: Vec<(usize, &Rule)> = rules
        .iter()
        .enumerate()
        .filter(|(_, r)| rule_hit(r, name, ext, size, mtime))
        .collect();
    if hit.is_empty() {
        return (None, Vec::new());
    }
    hit.sort_by(|a, b| b.1.conds.len().cmp(&a.1.conds.len()).then(a.0.cmp(&b.0)));
    let mut winner = Some(hit[0].1);
    if KEEP_EXTS.contains(&ext) {
        if let Some(w) = winner {
            let builtin = w.id.starts_with('D') || w.target == "快捷方式";
            if w.fallback || builtin {
                winner = None;
            }
        }
    }
    let conflicts = hit
        .iter()
        .skip(1)
        .filter(|(_, r)| !r.fallback)
        .map(|(_, r)| r.name.clone())
        .collect();
    (winner, conflicts)
}

/* ------------------------------ 扫描 ------------------------------ */

fn walk(dir: &Path, depth: usize, level: usize, acc: &mut Vec<Value>, skipped: &mut Vec<Value>) {
    if acc.len() >= MAX_FILES {
        return;
    }
    let rd = match std::fs::read_dir(dir) {
        Ok(r) => r,
        Err(e) => {
            skipped.push(json!({ "path": dir.to_string_lossy(), "reason": e.to_string() }));
            return;
        }
    };
    for ent in rd.flatten() {
        let p = ent.path();
        let name = ent.file_name().to_string_lossy().to_string();
        let md = match ent.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if md.is_dir() {
            if level < depth && !SKIP_DIRS.contains(&name.as_str()) && !name.starts_with('.') {
                walk(&p, depth, level + 1, acc, skipped);
            }
            continue;
        }
        if !md.is_file() {
            continue;
        }
        acc.push(json!({
            "path": p.to_string_lossy(),
            "name": name,
            "ext": ext_of(&name),
            "size": md.len(),
            "mtime": mtime_ms(&md),
        }));
    }
}

/// 规则校验：返回（有效条数，错误列表）
pub fn validate_only(v: &Value) -> (usize, Vec<Value>) {
    let (rules, errors) = compile_rules(v);
    (rules.len(), errors)
}

pub fn scan(root: &str, depth: usize) -> Value {
    let t0 = Instant::now();
    let dir = PathBuf::from(root);
    if !dir.is_dir() {
        return json!({ "ok": false, "error": format!("目录不存在：{root}") });
    }
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    walk(&dir, depth, 0, &mut files, &mut skipped);
    json!({
        "ok": true,
        "root": root,
        "files": files,
        "skipped": skipped,
        "durationMs": t0.elapsed().as_millis() as u64,
    })
}

/* ------------------------------ 计划 ------------------------------ */

/// 把规则的 target 拼到 root 下，只接受纯相对路径。
/// target 可被用户编辑、也可能从别处导入，出现 `..`、盘符或绝对路径就会把文件
/// 搬到用户完全没预期的地方（这是数据丢失级别的后果，不只是安全问题）。
pub fn safe_target(root: &Path, target: &str) -> Option<PathBuf> {
    let t = target.replace('\\', "/");
    if t.contains("..") || t.starts_with('/') || t.contains(':') {
        return None;
    }
    let mut p = root.to_path_buf();
    for seg in t.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        p.push(seg);
    }
    Some(p)
}

fn unique_dst(dst: &Path, taken: &mut std::collections::HashSet<String>) -> PathBuf {
    let key = dst.to_string_lossy().to_lowercase();
    if !dst.exists() && !taken.contains(&key) {
        taken.insert(key);
        return dst.to_path_buf();
    }
    let stem = dst.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = dst.extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
    let parent = dst.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    for i in 1..10000 {
        let cand = parent.join(format!("{stem} ({i}){ext}"));
        let k = cand.to_string_lossy().to_lowercase();
        if !cand.exists() && !taken.contains(&k) {
            taken.insert(k);
            return cand;
        }
    }
    dst.to_path_buf()
}

pub fn plan(root: &str, files: &Value, rules_v: &Value, mode: &str) -> Value {
    let (rules, rule_errors) = compile_rules(rules_v);
    let mut taken = std::collections::HashSet::new();
    let mut items = Vec::new();
    let mut by_target: serde_json::Map<String, Value> = serde_json::Map::new();
    let (mut matched, mut unmatched, mut conflicts) = (0, 0, 0);
    let mut unsafe_targets: Vec<String> = Vec::new();

    for f in files.as_array().cloned().unwrap_or_default() {
        let src = f.get("path").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let name = f.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let ext = f.get("ext").and_then(|x| x.as_str()).map(|s| s.to_string()).unwrap_or_else(|| ext_of(&name));
        let size = f.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
        let mtime = f.get("mtime").and_then(|x| x.as_i64()).unwrap_or(0);

        let (rule, conf) = pick_rule(&rules, &name, &ext, size, mtime);
        let matched_rule = rule.is_some();
        if !conf.is_empty() {
            conflicts += 1;
        }
        let mut dst = Value::Null;
        if let Some(r) = rule {
            match safe_target(Path::new(root), &r.target) {
                Some(base) => {
                    let d = unique_dst(&base.join(&name), &mut taken);
                    *by_target.entry(r.target.clone()).or_insert(json!(0)) =
                        json!(by_target.get(&r.target).and_then(|v| v.as_u64()).unwrap_or(0) + 1);
                    dst = json!(d.to_string_lossy());
                }
                None => {
                    // 不在这里打日志：organize 是纯逻辑模块，被 core-tests 直接引用，
                    // 依赖 crate::log 会把测试日志写进用户真实数据目录。
                    unsafe_targets.push(r.target.clone());
                }
            }
        }
        if matched_rule {
            matched += 1;
        } else {
            unmatched += 1;
        }
        items.push(json!({
            "src": src,
            "name": name,
            "ext": ext,
            "size": size,
            "mtime": mtime,
            "dst": dst,
            "targetFolder": rule.map(|r| r.target.clone()),
            "ruleName": rule.map(|r| r.name.clone()),
            "ruleId": rule.map(|r| r.id.clone()),
            "conflictWith": conf,
            "opType": if mode == "move" { "move" } else { "virtual_assign" },
            "status": if matched_rule { "pending" } else { "unmatched" },
            "selected": matched_rule,
        }));
    }

    json!({
        "ok": true,
        "items": items,
        "summary": {
            "total": matched + unmatched,
            "matched": matched,
            "unmatched": unmatched,
            "conflicts": conflicts,
            // 规则 target 含 .. / 盘符而被跳过的目标：界面据此提示，不用猜为什么少了文件
            "unsafeTargets": unsafe_targets,
            "byTarget": Value::Object(by_target),
        },
        "ruleErrors": rule_errors,
    })
}

/* ------------------------------ 执行 / 回滚 ------------------------------ */

fn new_batch_id() -> String {
    format!("B{}", crate::paths::now_ms())
}

/// 移动一个文件：同盘 rename，跨盘退化为 copy+remove
fn move_file(src: &Path, dst: &Path) -> Result<&'static str, String> {
    if let Some(p) = dst.parent() {
        std::fs::create_dir_all(p).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    match std::fs::rename(src, dst) {
        Ok(_) => Ok("rename"),
        Err(_) => {
            std::fs::copy(src, dst).map_err(|e| format!("复制失败：{e}"))?;
            std::fs::remove_file(src).map_err(|e| format!("删除源文件失败：{e}"))?;
            Ok("copy")
        }
    }
}

pub fn execute(store: &mut crate::store::Store, root: &str, items: &Value, mode: &str) -> Value {
    execute_with(store, root, items, mode, &mut |_, _| {})
}

/// 带进度回调的版本：每处理一个文件回报一次，前端进度条靠它
pub fn execute_with(
    store: &mut crate::store::Store,
    root: &str,
    items: &Value,
    mode: &str,
    progress: &mut dyn FnMut(usize, usize),
) -> Value {
    let batch_id = new_batch_id();
    let batch = json!({
        "id": batch_id,
        "created_at": crate::paths::now_ms(),
        "mode": if mode == "virtual" { "virtual" } else { "move" },
        "status": "executing",
        "rule_snapshot": json!({ "root": root }).to_string(),
        "summary": Value::Null,
    });
    store.db.batches.insert(0, batch);

    let (mut done, mut skipped, mut failed) = (0, 0, 0);
    let mut results = Vec::new();
    let todo = items.as_array().cloned().unwrap_or_default();
    let total = todo.len();
    let mut idx = 0usize;

    for it in todo {
        if it.get("selected").and_then(|v| v.as_bool()) == Some(false) {
            continue;
        }
        idx += 1;
        progress(idx, total);
        let src = it.get("src").and_then(|v| v.as_str()).unwrap_or("");
        let dst_s = it.get("dst").and_then(|v| v.as_str()).unwrap_or("");
        if src.is_empty() || dst_s.is_empty() {
            continue;
        }
        let (sp, dp) = (Path::new(src), Path::new(dst_s));
        if !sp.exists() {
            skipped += 1;
            results.push(json!({ "src": src, "dst": dst_s, "status": "skipped", "error": "源文件已不在" }));
            continue;
        }
        let op_id = crate::store::seq_next(store, "operation");
        match move_file(sp, dp) {
            Ok(method) => {
                done += 1;
                store.db.operations.push(json!({
                    "id": op_id,
                    "batch_id": batch_id,
                    "src_path": src,
                    "dst_path": dst_s,
                    "op_type": "move",
                    "status": "done",
                    "method": method,
                    "error": Value::Null,
                }));
                // 同步文件索引里的路径
                for f in store.db.files.iter_mut() {
                    if f.get("path").and_then(|v| v.as_str()) == Some(src) {
                        f["path"] = json!(dst_s);
                    }
                }
                results.push(json!({ "src": src, "dst": dst_s, "status": "done", "method": method }));
            }
            Err(e) => {
                failed += 1;
                store.db.operations.push(json!({
                    "id": op_id,
                    "batch_id": batch_id,
                    "src_path": src,
                    "dst_path": dst_s,
                    "op_type": "move",
                    "status": "failed",
                    "error": e,
                }));
                results.push(json!({ "src": src, "dst": dst_s, "status": "failed", "error": e }));
            }
        }
    }

    let status = if failed == 0 { "completed" } else if done > 0 { "partial" } else { "failed" };
    let summary = json!({ "done": done, "skipped": skipped, "failed": failed, "total": done + skipped + failed });
    if let Some(b) = store.db.batches.iter_mut().find(|b| b.get("id").and_then(|v| v.as_str()) == Some(batch_id.as_str())) {
        b["status"] = json!(status);
        b["summary"] = summary.clone();
    }
    store.save();
    json!({ "ok": true, "batchId": batch_id, "status": status, "summary": summary, "results": results })
}

pub fn batches(store: &crate::store::Store, limit: usize) -> Value {
    let out: Vec<Value> = store
        .db
        .batches
        .iter()
        .take(limit)
        .map(|b| {
            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let ops = store
                .db
                .operations
                .iter()
                .filter(|o| o.get("batch_id").and_then(|v| v.as_str()) == Some(id))
                .count();
            let mut v = b.clone();
            v["ops"] = json!(ops);
            v
        })
        .collect();
    json!({ "ok": true, "batches": out })
}

pub fn batch_detail(store: &crate::store::Store, id: &str) -> Value {
    let batch = store.db.batches.iter().find(|b| b.get("id").and_then(|v| v.as_str()) == Some(id)).cloned();
    let ops: Vec<Value> = store
        .db
        .operations
        .iter()
        .filter(|o| o.get("batch_id").and_then(|v| v.as_str()) == Some(id))
        .cloned()
        .collect();
    match batch {
        Some(b) => json!({ "ok": true, "batch": b, "ops": ops }),
        None => json!({ "ok": false, "error": "批次不存在" }),
    }
}

pub fn rollback(store: &mut crate::store::Store, id: &str) -> Value {
    let ops: Vec<Value> = store
        .db
        .operations
        .iter()
        .filter(|o| o.get("batch_id").and_then(|v| v.as_str()) == Some(id))
        .cloned()
        .collect();
    if ops.is_empty() {
        return json!({ "ok": false, "error": "这批没有可撤销的操作" });
    }
    let (mut restored, mut skipped, mut failed) = (0, 0, 0);
    // 逆序回退：后移动的先回来，避免同名互相覆盖
    for op in ops.iter().rev() {
        if op.get("status").and_then(|v| v.as_str()) != Some("done") {
            continue;
        }
        let src = op.get("src_path").and_then(|v| v.as_str()).unwrap_or("");
        let dst = op.get("dst_path").and_then(|v| v.as_str()).unwrap_or("");
        let (sp, dp) = (Path::new(src), Path::new(dst));
        if !dp.exists() {
            skipped += 1;
            continue;
        }
        if sp.exists() {
            skipped += 1; // 原位置已有同名文件，不覆盖
            continue;
        }
        match move_file(dp, sp) {
            Ok(_) => {
                restored += 1;
                for f in store.db.files.iter_mut() {
                    if f.get("path").and_then(|v| v.as_str()) == Some(dst) {
                        f["path"] = json!(src);
                    }
                }
            }
            Err(_) => failed += 1,
        }
    }
    if let Some(b) = store.db.batches.iter_mut().find(|b| b.get("id").and_then(|v| v.as_str()) == Some(id)) {
        b["status"] = json!(if failed == 0 { "rolled_back" } else { "partial_rolled_back" });
    }
    store.save();
    json!({
        "ok": true,
        "batchId": id,
        "status": if failed == 0 { "rolled_back" } else { "partial_rolled_back" },
        "restored": restored,
        "skipped": skipped,
        "failed": failed,
    })
}

/* ------------------------------ 查重 ------------------------------ */

fn file_digest(p: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut f = std::fs::File::open(p).ok()?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut f, &mut hasher).ok()?;
    Some(format!("{:x}", hasher.finalize()))
}

pub fn dupes(root: &str, depth: usize) -> Value {
    let t0 = Instant::now();
    let dir = PathBuf::from(root);
    if !dir.is_dir() {
        return json!({ "ok": false, "error": format!("目录不存在：{root}") });
    }
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    walk(&dir, depth, 0, &mut files, &mut skipped);

    // 先按大小分桶，只有大小相同的才去算哈希，避免全盘读一遍
    let mut by_size: std::collections::HashMap<u64, Vec<Value>> = std::collections::HashMap::new();
    for f in &files {
        let size = f.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
        if size == 0 {
            continue;
        }
        by_size.entry(size).or_default().push(f.clone());
    }

    let mut groups = Vec::new();
    for (size, cand) in by_size {
        if cand.len() < 2 {
            continue;
        }
        let mut by_hash: std::collections::HashMap<String, Vec<Value>> = std::collections::HashMap::new();
        for f in cand {
            let p = f.get("path").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(h) = file_digest(Path::new(p)) {
                by_hash.entry(h).or_default().push(f);
            }
        }
        for (h, list) in by_hash {
            if list.len() < 2 {
                continue;
            }
            let paths: Vec<Value> = list.iter().map(|f| json!({ "path": f.get("path"), "name": f.get("name") })).collect();
            groups.push(json!({
                "hash": h,
                "size": size,
                "wasted": size * (list.len() as u64 - 1),
                "files": paths,
            }));
        }
    }
    json!({
        "ok": true,
        "scanned": files.len(),
        "groups": groups,
        "durationMs": t0.elapsed().as_millis() as u64,
    })
}

/* ------------------------------ 分类 ------------------------------ */

fn cat_path(store: &crate::store::Store, mut id: i64) -> Vec<String> {
    let mut out = Vec::new();
    let mut guard = 0;
    loop {
        guard += 1;
        if guard > 32 {
            break;
        }
        let c = store.db.categories.iter().find(|c| c.get("id").and_then(|v| v.as_i64()) == Some(id));
        match c {
            Some(c) => {
                out.insert(0, c.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string());
                match c.get("parent_id").and_then(|v| v.as_i64()) {
                    Some(p) if p > 0 => id = p,
                    _ => break,
                }
            }
            None => break,
        }
    }
    out
}

pub fn categories(store: &crate::store::Store) -> Value {
    let list: Vec<Value> = store
        .db
        .categories
        .iter()
        .map(|c| {
            let id = c.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let count = store
                .db
                .members
                .iter()
                .filter(|m| m.get("category_id").and_then(|v| v.as_i64()) == Some(id))
                .count();
            json!({
                "id": id,
                "name": c.get("name"),
                "parent_id": c.get("parent_id"),
                "path": cat_path(store, id),
                "count": count,
            })
        })
        .collect();
    json!({ "ok": true, "categories": list })
}

pub fn category_create(store: &mut crate::store::Store, name: &str, parent_id: Option<i64>) -> Value {
    let name = name.trim();
    if name.is_empty() {
        return json!({ "ok": false, "error": "分类名不能为空" });
    }
    let id = crate::store::seq_next(store, "category") as i64;
    store.db.categories.push(json!({ "id": id, "name": name, "parent_id": parent_id.unwrap_or(0) }));
    store.save();
    json!({ "ok": true, "id": id })
}

pub fn category_find_or_create(store: &mut crate::store::Store, name: &str) -> i64 {
    let name = name.trim();
    if let Some(c) = store
        .db
        .categories
        .iter()
        .find(|c| c.get("name").and_then(|v| v.as_str()) == Some(name))
    {
        return c.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    }
    let id = crate::store::seq_next(store, "category") as i64;
    store.db.categories.push(json!({ "id": id, "name": name, "parent_id": 0 }));
    id
}

pub fn category_members(store: &crate::store::Store, id: i64) -> Value {
    let paths: Vec<String> = store
        .db
        .members
        .iter()
        .filter(|m| m.get("category_id").and_then(|v| v.as_i64()) == Some(id))
        .filter_map(|m| m.get("path").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    let files: Vec<Value> = paths
        .iter()
        .filter_map(|p| {
            store
                .db
                .files
                .iter()
                .find(|f| f.get("path").and_then(|v| v.as_str()) == Some(p.as_str()))
                .cloned()
        })
        .collect();
    json!({ "ok": true, "files": files })
}

/// 虚拟分类：只打标、不动文件
pub fn assign_virtual(store: &mut crate::store::Store, files: &Value, category_name: &str) -> Value {
    let cid = category_find_or_create(store, category_name);
    let mut added = 0;
    for f in files.as_array().cloned().unwrap_or_default() {
        let p = f.get("path").and_then(|v| v.as_str()).unwrap_or("");
        if p.is_empty() {
            continue;
        }
        let exists = store
            .db
            .members
            .iter()
            .any(|m| m.get("category_id").and_then(|v| v.as_i64()) == Some(cid) && m.get("path").and_then(|v| v.as_str()) == Some(p));
        if !exists {
            store.db.members.push(json!({ "category_id": cid, "path": p }));
            added += 1;
        }
        if !store.db.files.iter().any(|x| x.get("path").and_then(|v| v.as_str()) == Some(p)) {
            store.db.files.push(f.clone());
        }
    }
    store.save();
    json!({ "ok": true, "categoryId": cid, "added": added })
}

/// 按分类 ID 打标（截图归档用；分类是虚拟的，不动文件）
pub fn assign_to_category(store: &mut crate::store::Store, cid: i64, path: &str) -> Value {
    let exists_cat = store.db.categories.iter().any(|c| c.get("id").and_then(|v| v.as_i64()) == Some(cid));
    if !exists_cat {
        return json!({ "ok": false, "error": "分类不存在" });
    }
    let p = Path::new(path);
    if !p.exists() {
        return json!({ "ok": false, "error": "文件不在了" });
    }
    let dup = store
        .db
        .members
        .iter()
        .any(|m| m.get("category_id").and_then(|v| v.as_i64()) == Some(cid) && m.get("path").and_then(|v| v.as_str()) == Some(path));
    if !dup {
        store.db.members.push(json!({ "category_id": cid, "path": path }));
    }
    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let size = p.metadata().map(|m| m.len()).unwrap_or(0);
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !store.db.files.iter().any(|f| f.get("path").and_then(|v| v.as_str()) == Some(path)) {
        store.db.files.push(json!({
            "path": path, "name": name, "ext": ext, "size": size,
            "mtime": crate::paths::now_ms(), "source_type": "shot", "categories": [],
        }));
    }
    store.save();
    json!({ "ok": true, "duplicate": dup })
}

pub fn remove_member(store: &mut crate::store::Store, category_id: i64, path: &str) -> Value {
    let before = store.db.members.len();
    store
        .db
        .members
        .retain(|m| !(m.get("category_id").and_then(|v| v.as_i64()) == Some(category_id) && m.get("path").and_then(|v| v.as_str()) == Some(path)));
    let removed = before - store.db.members.len();
    store.save();
    json!({ "ok": true, "removed": removed })
}

/// 固态化分类：把成员真的搬进「分类名」文件夹
pub fn solidify(store: &mut crate::store::Store, category_id: i64, root: &str) -> Value {
    let names = cat_path(store, category_id);
    if names.is_empty() {
        return json!({ "ok": false, "error": "分类不存在" });
    }
    let folder = Path::new(root).join(names.join(std::path::MAIN_SEPARATOR_STR));
    let paths: Vec<String> = store
        .db
        .members
        .iter()
        .filter(|m| m.get("category_id").and_then(|v| v.as_i64()) == Some(category_id))
        .filter_map(|m| m.get("path").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    if paths.is_empty() {
        return json!({ "ok": true, "batchId": Value::Null, "moved": 0, "message": "该分类没有文件" });
    }
    let items: Vec<Value> = paths
        .iter()
        .filter_map(|p| {
            Path::new(p).file_name().map(|n| {
                json!({
                    "src": p,
                    "dst": folder.join(n).to_string_lossy(),
                    "selected": true,
                })
            })
        })
        .collect();
    execute(store, root, &Value::Array(items), "move")
}

/* ------------------------------ 搜索 ------------------------------ */

pub fn search(store: &crate::store::Store, q: &str, limit: usize) -> Value {
    let t0 = Instant::now();
    let needle = q.trim().to_lowercase();
    if needle.is_empty() {
        return json!({ "ok": true, "results": [], "tookMs": 0 });
    }
    let terms: Vec<String> = needle.split_whitespace().map(|s| s.to_string()).collect();

    let mut out = Vec::new();
    for f in &store.db.files {
        let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let path = f.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let hay = format!("{} {}", name.to_lowercase(), path.to_lowercase());
        if !terms.iter().all(|t| hay.contains(t)) {
            continue;
        }
        let cats: Vec<String> = store
            .db
            .members
            .iter()
            .filter(|m| m.get("path").and_then(|v| v.as_str()) == Some(path))
            .filter_map(|m| {
                let cid = m.get("category_id").and_then(|v| v.as_i64()).unwrap_or(0);
                let p = cat_path(store, cid);
                if p.is_empty() { None } else { Some(p.join(" / ")) }
            })
            .collect();
        out.push(json!({
            "path": path,
            "name": name,
            "ext": f.get("ext"),
            "size": f.get("size"),
            "mtime": f.get("mtime"),
            "source_type": "file",
            "categories": cats,
            "snippet": Value::Null,
        }));
        if out.len() >= limit {
            break;
        }
    }
    json!({ "ok": true, "results": out, "tookMs": t0.elapsed().as_millis() as u64 })
}

/// 建立/更新文件索引（整理扫描与看板都往里写）
pub fn index_files(store: &mut crate::store::Store, files: &Value) -> usize {
    let mut n = 0;
    for f in files.as_array().cloned().unwrap_or_default() {
        let p = f.get("path").and_then(|v| v.as_str()).unwrap_or("");
        if p.is_empty() {
            continue;
        }
        let mut row = f.clone();
        row["indexed_at"] = json!(crate::paths::now_ms());
        if let Some(slot) = store.db.files.iter_mut().find(|x| x.get("path").and_then(|v| v.as_str()) == Some(p)) {
            *slot = row;
        } else {
            store.db.files.push(row);
        }
        n += 1;
    }
    if n > 0 {
        store.db.files.sort_by(|a, b| {
            b.get("mtime").and_then(|v| v.as_i64()).unwrap_or(0)
                .cmp(&a.get("mtime").and_then(|v| v.as_i64()).unwrap_or(0))
        });
        store.db.files.truncate(50000);
    }
    n
}
