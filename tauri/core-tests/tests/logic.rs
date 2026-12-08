//! 纯逻辑回归测试：规则引擎 / 剪辑板存储 / 提醒调度 / 桌面格子。
//! 全部在本机（任何平台）可跑，不依赖 tauri 运行时。

use deskflow_core_tests::scroll_stitch as logic_scroll;
use deskflow_core_tests::{boards, memo, organize, paths, store};
use deskflow_core_tests::{tmp_dir, tmp_store};
use serde_json::json;

fn clip(hash: &str, text: &str) -> store::Clip {
    store::Clip {
        id: 0,
        kind: "text".into(),
        text: text.into(),
        file: String::new(),
        width: 0,
        height: 0,
        bytes: text.len() as u64,
        at: deskflow_core_tests::paths::now_ms(),
        hash: hash.into(),
    }
}

fn shot(id: &str) -> store::Shot {
    store::Shot {
        id: id.into(),
        path: format!("/nonexistent/{id}.png"),
        name: format!("{id}.png"),
        width: 10,
        height: 10,
        at: 0,
        layers: "[]".into(),
        ocr_text: String::new(),
        ocr_status: "none".into(),
        indexed: false,
    }
}

/* ------------------------------ 剪贴板存储 ------------------------------ */

#[test]
fn clip_dedup_by_hash() {
    let mut st = tmp_store("clip-dedup");
    assert!(st.push_clip(clip("h1", "第一条")), "首次写入应成功");
    assert!(!st.push_clip(clip("h1", "第一条")), "同 hash 重复写入应被拒");
    assert_eq!(st.db.clips.len(), 1);
    assert_eq!(st.db.next_clip, 2, "被拒的重复项不应占用 id");
}

#[test]
fn clip_newest_first() {
    let mut st = tmp_store("clip-order");
    st.push_clip(clip("a", "A"));
    st.push_clip(clip("b", "B"));
    assert_eq!(st.db.clips[0].text, "B", "最新一条应在最前");
}

#[test]
fn clip_list_limit_and_search() {
    let mut st = tmp_store("clip-search");
    for i in 0..5 {
        st.push_clip(clip(&format!("k{i}"), &format!("内容{i}")));
    }
    assert_eq!(st.clips("", 3).len(), 3, "limit 应生效");
    assert_eq!(st.clips("内容3", 10).len(), 1, "按文本能搜到");
    assert_eq!(st.clips("不存在", 10).len(), 0);
}

#[test]
fn clip_clear_reports_count() {
    let mut st = tmp_store("clip-clear");
    st.push_clip(clip("a", "A"));
    st.push_clip(clip("b", "B"));
    assert_eq!(st.clear_clips(), 2, "清空应返回真实条数");
    assert!(st.db.clips.is_empty());
}

/* ------------------------------ 持久化 ------------------------------ */

#[test]
fn save_then_load_roundtrip() {
    let mut st = tmp_store("roundtrip");
    st.push_clip(clip("r1", "跨进程保持"));
    st.add_shot(shot("s1"));
    let path = st.path.clone();
    let reloaded = store::Store {
        db: serde_json::from_str::<store::Db>(&std::fs::read_to_string(&path).unwrap()).unwrap(),
        path,
    };
    assert_eq!(reloaded.db.clips.len(), 1);
    assert_eq!(reloaded.db.clips[0].text, "跨进程保持");
    assert_eq!(reloaded.db.shots.len(), 1);
}

#[test]
fn remove_shots_returns_real_count() {
    let mut st = tmp_store("remove-shots");
    st.add_shot(shot("a"));
    st.add_shot(shot("b"));
    st.add_shot(shot("c"));
    let n = st.remove_shots(&["a".to_string(), "c".to_string(), "不存在".to_string()]);
    assert_eq!(n, 2, "只应统计真正删掉的条目");
    assert_eq!(st.db.shots.len(), 1);
    assert_eq!(st.db.shots[0].id, "b");
}

/* ------------------------------ 规则引擎 ------------------------------ */

#[test]
fn ext_of_edge_cases() {
    assert_eq!(organize::ext_of("a.pdf"), "pdf");
    assert_eq!(organize::ext_of("a.PDF"), "pdf", "扩展名统一小写");
    assert_eq!(organize::ext_of("a.tar.gz"), "gz");
    assert_eq!(organize::ext_of("noext"), "");
    assert_eq!(organize::ext_of(".gitignore"), "");
}

#[test]
fn default_rules_have_no_errors() {
    let rules = organize::default_rules();
    assert!(rules.as_array().map(|a| !a.is_empty()).unwrap_or(false), "默认规则不能为空");
    let (n, errs) = organize::validate_only(&rules);
    assert!(n >= 1);
    assert!(errs.is_empty(), "默认规则不该有校验错误：{errs:?}");
}

#[test]
fn bad_rule_is_reported() {
    let bad = json!([
        { "id": "x", "name": "", "target": "", "enabled": true,
          "matchMode": "all", "conditions": [{ "type": "ext", "values": [] }] }
    ]);
    let (n, errs) = organize::validate_only(&bad);
    assert_eq!(n, 0, "坏规则不该编译进有效集合");
    assert_eq!(errs.len(), 1, "应按规则归组报错：{errs:?}");
    // 结构是 [{ rule, errors: [{ field, message }] }]
    let fields: Vec<String> = errs[0]["errors"]
        .as_array()
        .expect("errors 应是数组")
        .iter()
        .filter_map(|e| e.get("field").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    assert!(fields.iter().any(|f| f == "name"), "空规则名应报错：{fields:?}");
    assert!(fields.iter().any(|f| f == "target"), "空目标应报错：{fields:?}");
    assert!(fields.iter().any(|f| f.starts_with("conditions")), "空扩展名列表应报错：{fields:?}");
}

#[test]
fn plan_matches_by_extension() {
    let root = tmp_dir("plan");
    let rules = organize::default_rules();
    let files = json!([
        { "path": format!("{}/a.pdf", root.to_string_lossy()), "name": "a.pdf", "ext": "pdf", "size": 100, "mtime": 0 },
        { "path": format!("{}/b.zip", root.to_string_lossy()), "name": "b.zip", "ext": "zip", "size": 200, "mtime": 0 }
    ]);
    let out = organize::plan(&root.to_string_lossy(), &files, &rules, "move");
    assert_eq!(out["ok"], json!(true));
    let items = out["items"].as_array().expect("items 应是数组");
    assert_eq!(items.len(), 2);
    for it in items {
        assert_eq!(it["status"], json!("pending"), "默认规则应能匹配 pdf/zip：{it}");
        assert!(it["dst"].as_str().map(|s| !s.is_empty()).unwrap_or(false), "命中项必须有目标路径");
    }
    assert_eq!(out["summary"]["matched"], json!(2));
}

#[test]
fn plan_leaves_unknown_ext_unmatched() {
    let root = tmp_dir("plan2");
    let files = json!([
        { "path": format!("{}/x.qqq", root.to_string_lossy()), "name": "x.qqq", "ext": "qqq", "size": 1, "mtime": 0 }
    ]);
    let out = organize::plan(&root.to_string_lossy(), &files, &organize::default_rules(), "move");
    let it = &out["items"][0];
    // 默认规则最后有一条 nameRegex .* 的「其他归档」兜底，未知扩展名会归到未分类文件夹
    assert_eq!(it["status"], json!("pending"), "默认规则有兜底项，应命中：{it}");
    assert_eq!(it["targetFolder"], json!("其他"), "兜底目标应是「其他」：{it}");
}

/* ------------------------------ 提醒 ------------------------------ */

#[test]
fn memo_crud_and_fire_once() {
    let mut st = tmp_store("memo");
    let past = deskflow_core_tests::paths::now_ms() - 5_000;
    // 前端 remAdd 传的是 { text, dueAt }，不是 at
    let r = memo::add(&mut st, &json!({ "text": "到点了", "dueAt": past }));
    assert_eq!(r["ok"], json!(true), "add 必须接受 dueAt：{r}");
    let id = r["item"]["id"].as_u64().expect("返回里应有 item.id");

    let due = memo::take_due(&mut st);
    assert_eq!(due.len(), 1, "到点提醒应弹出");
    assert_eq!(due[0]["id"], json!(id));
    assert!(memo::take_due(&mut st).is_empty(), "同一条不应重复弹出");

    let l = memo::list(&st);
    assert!(l["items"].as_array().map(|a| a.len() == 1).unwrap_or(false), "list 必须返回 items（前端 loadReminders 读这个）：{l}");
    assert_eq!(l["pending"], json!(1));
    assert_eq!(l["items"][0]["dueAt"], json!(past), "字段名必须是 dueAt");
}

#[test]
fn memo_rejects_empty_text_and_missing_time() {
    let mut st = tmp_store("memo-bad");
    assert_eq!(memo::add(&mut st, &json!({ "text": "  ", "dueAt": 1 }))["ok"], json!(false));
    assert_eq!(memo::add(&mut st, &json!({ "text": "x", "dueAt": 0 }))["ok"], json!(false));
    assert!(st.db.reminders.is_empty());
}

#[test]
fn memo_done_does_not_fire() {
    let mut st = tmp_store("memo-done");
    let past = deskflow_core_tests::paths::now_ms() - 1_000;
    let r = memo::add(&mut st, &json!({ "text": "已完成", "dueAt": past }));
    let id = r["item"]["id"].as_u64().unwrap();
    memo::done(&mut st, id);
    assert!(memo::take_due(&mut st).is_empty(), "已完成的提醒不该再弹");
}

#[test]
fn memo_snooze_pushes_future() {
    let mut st = tmp_store("memo-snooze");
    let past = deskflow_core_tests::paths::now_ms() - 1_000;
    let r = memo::add(&mut st, &json!({ "text": "稍后", "dueAt": past }));
    let id = r["item"]["id"].as_u64().unwrap();
    memo::snooze(&mut st, id, 10);
    assert!(memo::take_due(&mut st).is_empty(), "推迟后 10 分钟内不该触发");
}

/* ------------------------------ 桌面格子 ------------------------------ */

#[test]
fn board_create_list_remove() {
    let mut st = tmp_store("board");
    let dir = tmp_dir("board-dir");
    let c = boards::create(&mut st, &json!({ "name": "工作台", "dir": dir.to_string_lossy() }));
    assert_eq!(c["ok"], json!(true), "{c}");
    assert_eq!(boards::list(&st)["boards"].as_array().map(|a| a.len()), Some(1));

    let id = boards::list(&st)["boards"][0]["id"].as_str().unwrap().to_string();
    boards::remove(&mut st, &id);
    assert_eq!(boards::list(&st)["boards"].as_array().map(|a| a.len()), Some(0));
}

#[test]
fn board_add_items_and_entries() {
    let mut st = tmp_store("board-items");
    // 目录格子只展示目录内容，不接受手工加文件；要加零散文件得用 kind=pin
    boards::create(&mut st, &json!({ "name": "收集", "kind": "pin" }));
    let id = boards::list(&st)["boards"][0]["id"].as_str().unwrap().to_string();

    let dir = tmp_dir("board-files");
    let f1 = dir.join("a.pdf");
    let f2 = dir.join("b.pdf");
    std::fs::write(&f1, b"x").unwrap();
    std::fs::write(&f2, b"y").unwrap();
    // 前端 boardsAddItems(id, paths) 传的是路径字符串数组
    let r = boards::add_items(
        &mut st,
        &json!({ "id": id, "paths": [f1.to_string_lossy(), f2.to_string_lossy(), "/不存在/x.pdf"] }),
    );
    assert_eq!(r["ok"], json!(true), "{r}");
    assert_eq!(r["added"], json!(2), "只应记录真实存在的文件：{r}");

    let e = boards::entries(&st, &id);
    assert_eq!(e["entries"].as_array().map(|a| a.len()), Some(2), "entries 必须返回 items：{e}");

    // 重复添加不应重复计数
    let again = boards::add_items(&mut st, &json!({ "id": id, "paths": [f1.to_string_lossy()] }));
    assert_eq!(again["added"], json!(0), "同一路径不该重复加入：{again}");
}

/// 归档目标只允许 root 下的纯相对路径。
/// 规则 target 可被编辑、也可能导入，`..` 或盘符会把文件搬到完全没预期的地方。
#[test]
fn organize_target_cannot_escape_root() {
    use deskflow_core_tests::organize::safe_target;
    use std::path::Path;

    let root = Path::new("C:/Users/k/Downloads/DeskFlow");

    // 正常层级照常拼接
    assert_eq!(
        safe_target(root, "图片/截图").unwrap(),
        root.join("图片").join("截图")
    );
    // 反斜杠也认
    assert_eq!(
        safe_target(root, "文档\\合同").unwrap(),
        root.join("文档").join("合同")
    );
    // 空串、点号不该造出多余层级
    assert_eq!(safe_target(root, "").unwrap(), root.to_path_buf());
    assert_eq!(safe_target(root, "./a/./b").unwrap(), root.join("a").join("b"));

    // 越界一律拒绝
    assert!(safe_target(root, "..").is_none());
    assert!(safe_target(root, "../../Windows").is_none());
    assert!(safe_target(root, "a/../../b").is_none());
    assert!(safe_target(root, "/etc").is_none());
    assert!(safe_target(root, "D:/elsewhere").is_none());
    assert!(safe_target(root, "C:evil").is_none());
}

/// 默认热键必须和托盘菜单文案一致。
/// 曾经默认是 Alt+A、菜单写 Ctrl+Alt+A，用户照着菜单按完全没反应。
#[test]
fn default_hotkeys_match_tray_labels() {
    let c = store::default_config();
    assert_eq!(c["hotkey"], "Ctrl+Alt+A");
    assert_eq!(c["hotkeys"]["capture"], "Ctrl+Alt+A");
    assert_eq!(c["hotkeys"]["pin"], "Ctrl+Alt+W");
    assert_eq!(c["hotkeys"]["stopRec"], "Ctrl+Alt+R");
}

/// 关闭主窗口的默认行为是驻留托盘（设置页那句「关闭主窗口后仍在托盘运行」）。
#[test]
fn default_close_to_tray_is_true() {
    assert_eq!(store::default_config()["closeToTray"], true);
}

/// 删除类命令的越界守卫：只放行 root 之内的真实路径。
#[test]
fn inside_blocks_escape_and_missing() {
    let root = tmp_dir("inside").join("root");
    std::fs::create_dir_all(&root).unwrap();
    let f = root.join("a.mp4");
    std::fs::write(&f, b"x").unwrap();
    assert!(paths::inside(&root, &f));

    let out = tmp_dir("inside-out").join("outside.mp4");
    std::fs::create_dir_all(out.parent().unwrap()).unwrap();
    std::fs::write(&out, b"x").unwrap();
    assert!(!paths::inside(&root, &out));

    // 用 .. 绕出去也必须挡住
    assert!(!paths::inside(&root, &root.join("../outside.mp4")));
    // 不存在的路径一律拒绝（canonicalize 失败）
    assert!(!paths::inside(&root, &root.join("nope.mp4")));
}

/* ---------------- 滚动长截图对齐（固定栏 / 重复纹理） ---------------- */

fn synth_frame(w: u32, h: u32, f: impl Fn(u32, u32) -> u8) -> Vec<u8> {
    let mut v = vec![0u8; (w * h * 4) as usize];
    for y in 0..h {
        for x in 0..w {
            let i = ((y * w + x) * 4) as usize;
            let g = f(x, y);
            v[i] = g;
            v[i + 1] = g;
            v[i + 2] = g;
            v[i + 3] = 255;
        }
    }
    v
}

/// 吸顶栏 + 固定底栏必须被识别出来：它们每帧一样，参与匹配会把整段内容顶偏。
#[test]
fn static_bands_finds_fixed_header_and_footer() {
    let (w, h) = (200u32, 600u32);
    let mk = |off: u32| {
        synth_frame(w, h, move |_x, y| {
            if y < 40 {
                250 // 吸顶栏
            } else if y >= h - 30 {
                10 // 固定底栏
            } else {
                (40u32.wrapping_add(y + off) % 200) as u8 + 20
            }
        })
    };
    let (t, b) = logic_scroll::static_bands(&mk(0), &mk(57), w, h);
    assert_eq!((t, b), (40, 30), "应识别出顶部 40 行、底部 30 行为固定栏");
}

/// 正常滚动：新帧内容区顶部与长图末尾有 150 行重叠，必须算出来且不判 ambiguous。
#[test]
fn find_overlap_detects_known_shift() {
    let (w, h) = (200u32, 600u32);
    let frame = synth_frame(w, h, |x, y| ((y / 4 + x / 7) % 200) as u8);
    // tail：前 250 行用另一套纹理，后 150 行原样复制 frame 的前 150 行
    let mut tail = synth_frame(w, 400, |x, y| (255 - ((y / 5 + x / 3) % 180)) as u8);
    let rb = (w * 4) as usize;
    for y in 0..150usize {
        let src = y * rb;
        let dst = (250 + y) * rb;
        tail[dst..dst + rb].copy_from_slice(&frame[src..src + rb]);
    }
    let r = logic_scroll::find_overlap(&tail, w, 400, &frame, h, 0, 0, 16, 1400)
        .expect("应当找得到重叠");
    assert_eq!(r.rows, 150, "重叠行数应为 150");
    assert!(!r.ambiguous, "唯一解不应被判为不可信");
}

/// 纯色/重复纹理：任何位移都"看着像"，必须判 ambiguous 让调用方丢帧，而不是错拼。
#[test]
fn find_overlap_flags_repetitive_texture() {
    let (w, h) = (200u32, 600u32);
    let flat = synth_frame(w, h, |_x, _y| 128);
    let r = logic_scroll::find_overlap(&flat, w, 400, &flat, h, 0, 0, 16, 1400);
    match r {
        Some(x) => assert!(x.ambiguous, "纯色内容必须被判为不可信"),
        None => {} // 直接拒接也等价于「不可信」
    }
}

/// 完全接不上时必须返回 None，不能硬拼。
#[test]
fn find_overlap_returns_none_when_no_match() {
    let (w, h) = (200u32, 600u32);
    let a = synth_frame(w, h, |x, y| ((y / 3 + x / 5) % 200) as u8);
    let b = synth_frame(w, h, |x, y| (255 - ((y / 7 + x / 11) % 200)) as u8);
    assert!(logic_scroll::find_overlap(&a, w, 400, &b, h, 0, 0, 16, 1400).is_none());
}
