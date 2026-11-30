# 桌面效率工作台 PRD v3.1（完整版）

**状态**：可动工。技术选型基于 2026-11-30 可验证的开源项目状态，每条主路径均有真实 crate/repo 支撑。
**范围**：v1.0 交付 A 文件整理 + B 截图 OCR 索引。录屏作为 v1.1 完整交付，v1.0 不做半成品入口。


## 1. 定位与边界

一句话：**以可逆整理为信任底座，把截图与本地 OCR 索引串成可检索的桌面工作流。**

目标用户：桌面文件堆积、害怕整理后找不到文件的知识工作者；高频截图、需要 OCR 提取文字并归档的用户；要求 OCR 与索引完全本地运行、不上传任何内容的隐私敏感用户。

**v1.0 不做**：系统级虚拟盘符、云同步、在线 OCR 默认路径、直播推流、自动删除重复文件、录屏。

**v1.1 新增**：录屏完整能力（全屏/选区/窗口、摄像头可选画中画、麦克风+系统混音、鼠标跟随、MP4 输出、录制入索引）。


## 2. 模块 A：文件整理

### 2.1 核心用户故事

> 我桌面堆了上百个文件。我想让工具帮我整理，但我最大的恐惧是整理完找不到东西。我需要先看到它打算怎么整理，执行前逐条否决；整理完后悔可以一键回原样；也可以选择先不移动文件，只让我按内容搜到它。

### 2.2 数据模型（M0 冻结，SQLite DDL）

```sql
CREATE TABLE operation_batches (
  id            TEXT PRIMARY KEY,
  created_at    INTEGER NOT NULL,
  mode          TEXT NOT NULL CHECK(mode IN ('move','virtual')),
  status        TEXT NOT NULL CHECK(status IN
    ('draft','previewed','executing','completed','partial','failed',
     'rolled_back','partially_rolled_back')),
  rule_snapshot TEXT NOT NULL,
  summary       TEXT
);

CREATE TABLE operations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id   TEXT NOT NULL REFERENCES operation_batches(id),
  src_path   TEXT NOT NULL,
  dst_path   TEXT,
  op_type    TEXT NOT NULL CHECK(op_type IN ('move','rename','virtual_assign')),
  file_hash  TEXT,
  status     TEXT NOT NULL CHECK(status IN ('pending','done','skipped','failed','rolled_back')),
  error      TEXT
);

CREATE TABLE files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  path        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  ext         TEXT,
  size        INTEGER,
  mtime       INTEGER,
  blake3      TEXT,
  source_type TEXT NOT NULL DEFAULT 'normal'
              CHECK(source_type IN ('normal','screenshot','recording')),
  source_ref  TEXT
);

CREATE TABLE virtual_categories (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name      TEXT NOT NULL,
  parent_id INTEGER REFERENCES virtual_categories(id)
);

CREATE TABLE virtual_members (
  category_id INTEGER NOT NULL REFERENCES virtual_categories(id),
  file_id     INTEGER NOT NULL REFERENCES files(id),
  PRIMARY KEY (category_id, file_id)
);

CREATE VIRTUAL TABLE ocr_fts USING fts5(
  text, file_id UNINDEXED, source_type UNINDEXED
);
```

**跨模块关联键（M0 冻结，E2E-1 依赖）** ：截图入索引时 `files.source_ref = 'shots/{id}'`，`shots/{id}/manifest.json` 中的 `file_id` 回指 `files.id`。双向可查。

### 2.3 功能需求与验收

| ID   | 需求                | 优先级 | 可动工定义                                                   | 验收 / 失败路径                                              |
| ---- | ------------------- | ------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| A-1  | 扫描 + dry-run 预览 | P0     | 扫描桌面/指定目录，生成源路径→目标路径完整列表，执行前逐条勾选/排除；预览阶段只读元数据，不触碰文件系统 | 预览前后目录 BLAKE3 一致；1万文件 P95 ≤5s；权限不足目录计入 `skipped` 报告，不中断 |
| A-2  | 规则引擎            | P0     | 扩展名、文件名正则、修改时间范围、大小范围组合；`MatchMode::All / Any`；冲突时**条件数量更多的规则优先**，同数量按规则列表顺序 | 命中可解释；冲突在预览中标记 `conflict_with`；非法正则返回 `Result` 不崩溃 |
| A-3  | 可逆操作日志与回撤  | P0     | 每次执行生成 JSON 批次；回撤按 `operations.id DESC` 逆序；**回撤前比对当前 hash 与 `operation.file_hash`** | 未变更文件 100% 恢复原路径/原名；已变更文件跳过并报告“文件已变更”，**不覆盖用户修改**；目标已存在不覆盖并报告；缺失文件跳过报告；中断后可识别已执行部分 |
| A-4  | 虚拟分类 + 固化     | P0     | 虚拟模式只写 `virtual_members` 和 `virtual_assign` 操作，不移动文件；固化按分类层级在真实文件系统建文件夹并移动，生成**新** `operation_batches`（`mode='move'`），**虚拟分类关系保留** | 固化前先预览；固化回撤 = 文件移回原位 + `virtual_members` 恢复到固化前状态（从固化批次 `rule_snapshot` 还原）；切换模式不丢分类 |
| A-5  | 内容搜索            | P0     | 文件名 + 截图 OCR 文字（FTS5）+ 虚拟分类名；结果展示缩略图、修改时间、真实路径 | 截图 OCR 完成后 ≤5s 可搜；1万文件 P95 ≤1s                    |
| A-6  | 重复候选检测        | P1     | BLAKE3 内容哈希 + 大小预过滤，**只报告不删除**               | 不自动删除；可忽略误报                                       |

**回撤产品文案硬性要求**：不得写“100% 恢复”。写“恢复未变更文件，已变更文件报告跳过”。

### 2.4 规则引擎参考实现模型

```rust
struct Rule { name: String, match_mode: MatchMode, conditions: Vec<Condition> }
enum Condition {
    ExtIn(Vec<String>),
    NameRegex(String),
    MtimeRange(i64, i64),
    SizeRange(u64, u64),
}
```


## 3. 模块 B：截图

### 3.1 核心用户故事

> 我截图后想直接标注、打马赛克、识别文字，然后钉在屏幕上或存进一个以后能搜到的地方。我不想在三个软件之间倒腾。

### 3.2 存储 Schema（M0 冻结）

目录：`{app_data_dir}/shots/{id}/`

| 文件            | 内容                                                         | 清理策略                                 |
| --------------- | ------------------------------------------------------------ | ---------------------------------------- |
| `manifest.json` | `{id, created_at, source, width, height, layers_ref, ocr_status, file_id, tags}` | 随原图保留                               |
| `original.png`  | 原图，无损                                                   | 默认保留                                 |
| `layers.json`   | 标注/马赛克操作序列（见 3.3）                                | 默认保留；清理前提示“可重编辑能力将丢失” |
| `flat.webp`     | 导出扁平图，**不可逆**                                       | 可清理                                   |
| `ocr.json`      | `{text, blocks:[{text,bbox,confidence}], table?}`            | 随原图保留                               |

### 3.3 图层模型（马赛克可重编辑的核心）

```rust
enum Layer {
    Rect { x: f32, y: f32, w: f32, h: f32, color: Color, thickness: f32 },
    Arrow { from: Point, to: Point, color: Color, thickness: f32 },
    Text { x: f32, y: f32, content: String, font_size: f32, color: Color },
    Sequence { x: f32, y: f32, number: u32 },
    Pen { points: Vec<Point>, color: Color, thickness: f32 },
    Highlight { points: Vec<Point>, color: Color },
    Mosaic { region: MosaicRegion, block_size: u32 },
    Blur { region: BlurRegion, radius: f32 },
}
```

**硬性规则（MUST）** ：`original.png` + `layers.json` 在编辑时实时合成。马赛克/模糊作为独立 Layer 存在，可删除/修改后重新合成。**禁止将马赛克烘焙进 `original.png`**。`flat.webp` 只在导出时生成。

### 3.4 功能需求与验收

| ID   | 需求                      | 优先级 | 可动工定义                                                   | 验收 / 失败路径                                              |
| ---- | ------------------------- | ------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| B-1  | 区域/窗口/全屏/滚动长截图 | P0     | `xcap` 做基础捕获；滚动长截图垂直逐帧拼接，重叠区域模板匹配  | 多显示器可框选；高 DPI 不模糊；拼接缝隙可接受，失败可重试；Wayland 下屏幕捕获降级提示 |
| B-2  | 标注工具集                | P0     | 矩形/箭头/文字/序号/画笔/高亮；图层可选中、移动、缩放、删除、撤销重做 | 不破坏 `original.png`；撤销重做 20 步稳定；文字可编辑        |
| B-3  | 马赛克/模糊 + 可重编辑    | P0     | 按 3.3 图层模型；矩形/画笔涂抹                               | 保存后重新打开可删除马赛克 Layer 恢复原图；导出 `flat.webp` 为扁平化；产品文案仅对编辑者承诺可重编辑，不承诺导出图可逆 |
| B-4  | 本地 OCR                  | P0     | **主路径：`alvio-ocr`（ONNX Runtime + PP-OCRv6，MIT 许可）** 。子进程运行，空闲存活 5 分钟超时退出。模型按需下载或内嵌字典。兜底：`pure-onnx-ocr`（纯 Rust，tract-onnx，无 C/C++ 依赖）作为无 ONNX Runtime 环境的 fallback | 热进程 1080p 区域 P95 ≤2s（`alvio-ocr` 官方 benchmark 单图约 85ms，留足余量）；基准集字符准确率 ≥90%，行召回 ≥85%（基准集 M0 定义：中文/中英混排/表格/深色模式/低分辨率各占比例）；冷 OCR 与热 OCR 分指标 |
| B-5  | 钉图                      | P0     | 每个钉图独立 Tauri 窗口：`transparent: true, alwaysOnTop: true, decorations: false, skipTaskbar: true`。鼠标穿透 Windows 使用 `WS_EX_TRANSPARENT`（`tauri-plugin-wallpaper` 的 Pin Mode 或原生 overlay） | 多窗口独立；穿透可开关；关闭释放资源；不可穿透模式作为 fallback |
| B-6  | 截图→索引联动             | P0     | 截图保存时写入 `shots/{id}/`，插入 `files`（`source_type='screenshot'`, `source_ref='shots/{id}'`），OCR 文字写入 `ocr_fts`；`manifest.file_id` 回写 | E2E-1 通过；索引延迟 ≤5s；截图编辑器内提供“不索引此截图”开关，不依赖目录排除 |
| B-7  | 截图历史                  | P1     | 时间线浏览、筛选、重新导出                                   | 历史可筛选；导出成功                                         |

**B-3 产品文案边界**：可重编辑只在应用内历史图片上成立，`flat.webp` 不可逆。不得对最终接收者承诺“马赛克可撤销”。

### 3.5 OCR 子进程生命周期（明确）

- OCR 在独立子进程中运行，空闲存活 **5 分钟**，超时退出；
- 模型加载时间不计入单次 OCR 延迟指标；
- 冷 OCR（进程未运行）与热 OCR（进程已加载模型）分别验收；
- `alvio-ocr` 的“零配置”特性（缺失模型自动下载到用户 cache）与 B-4 的按需下载策略直接对齐。

**OCR 选型的工程依据**：`alvio-ocr` 基于 ONNX Runtime + PP-OCRv6，官方 benchmark 在 Windows 11 上单图 CPU 延迟约 85ms，中文在统一 50 语言模型内支持，MIT 许可，输出含 bounding box、置信度和结构化 reading lines。`pure-onnx-ocr` 是纯 Rust（tract-onnx）替代，不依赖 ONNX Runtime，作为 fallback 保留。`ocrs-cjk` 仍处于 early preview，**不作为主路径**。


## 4. 模块 C：录屏（v1.1 完整交付，v1.0 不做入口）

v1.0 不提供录屏入口。v1.1 交付 C-1~C-6 完整能力。

### 4.1 采集模型（M0 架构预留，M0 不实现采集）

```
Source: Display (pinray / windows-capture) | SystemAudio (pinray / WASAPI)
      | Microphone (cpal) | Camera (nokhwa, 可选)
  → SceneGraph (composite, Camera 在编码前决定是否挂载)
  → Encoder (H.264, Media Foundation 硬件编码优先)
  → Mux (MP4)
```

**硬性规则**：Camera source 在 SceneGraph 之前决定是否挂载。**关闭摄像头时，Camera source 不进入 SceneGraph，因此不进入 mux**。M0 必须完成此模型的架构评审，`Source::Camera` 枚举变体和挂载点必须预留。

### 4.2 技术选型依据（Windows 平台，基于真实 crate）

| 层               | 决策                                                         | 真实依据                                                     |
| ---------------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| 屏幕 + 系统音频  | **`pinray-core`** ：Windows 上使用 DXGI Desktop Duplication + Windows Graphics Capture + WASAPI loopback，系统音频与视频同一时钟时间戳 | 跨平台覆盖最全；不依赖 `cpal` 做系统音频                     |
| 麦克风           | **`cpal`** ：WASAPI 输入设备采集，填充 `pinray-core` 未覆盖的麦克风缺口 | `pinray-core` 不提供麦克风采集                               |
| 摄像头           | **`nokhwa`** ：Windows Media Foundation 后端，跨平台摄像头采集 | `crabcamera` 已验证 `nokhwa` + MediaFoundation 在 Windows 上的可用性 |
| 编码/mux         | `windows-capture` 或 Media Foundation 硬件编码；`FastCast` 是完整的 Windows 原生参考实现（WGC + WASAPI + Media Foundation + Webcam 叠加 + MP4） | Windows 专用，硬件编码稳定                                   |
| 混音             | `cpal` 麦克风 + `pinray-core` 系统音频 → 混音后进入编码      | 分别解决采集，统一时钟                                       |
| 摄像头画中画合成 | SceneGraph 在编码前合成；`FastCast` 证明 Windows 原生 Rust 可实现 Webcam 叠加 + MP4 单文件输出 | 不在编码后处理                                               |

### 4.3 功能需求

| ID   | 需求                | 优先级  | 可动工定义                                                   | 验收                                                      |
| ---- | ------------------- | ------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| C-1  | 全屏/选区/窗口录制  | v1.1 P0 | 悬浮控制条独立轻量窗口，不走 Tauri WebView 渲染主循环        | 三种源可录；控制条不拖累主线程                            |
| C-2  | 摄像头可选 + 画中画 | v1.1 P0 | 录制前开关；位置/大小/圆形矩形可调；**关闭时 Camera source 不进入 SceneGraph** | 关闭摄像头输出无摄像头轨道；架构经 M0 评审                |
| C-3  | 麦克风 + 系统声音   | v1.1 P0 | `cpal` 麦克风 + `pinray-core` 系统音频；分别开关；混音音量可调；录制前电平指示 | 10 分钟音画漂移 ≤100ms；单开/双开/混音三种模式可听审通过  |
| C-4  | 鼠标跟随/点击效果   | v1.1 P0 | 跟随鼠标区域录制；点击高亮、轨迹增强独立开关                 | 跟随不抖动；可关闭                                        |
| C-5  | 输出与质量          | v1.1 P1 | MP4 H.264，1080p30；硬件编码可用优先                         | 文件可播放；异常退出保留 `.part.mp4` 临时分片，重启可恢复 |
| C-6  | 录制→整理联动       | v1.1 P1 | 自动归入“录屏素材”虚拟目录；文件名含 `{timestamp}_{window_title}`；`files.source_ref='recordings/{id}'` | 可按时间/来源筛选                                         |


## 5. 跨模块端到端验收

| ID    | 任务                                            | 门槛                                                 | 阻塞阶段  |
| ----- | ----------------------------------------------- | ---------------------------------------------------- | --------- |
| E2E-1 | 文件面板按截图文字搜到图片 → 重新标注 → 钉图    | 全链路无断点，索引 ≤5s                               | M2 硬门槛 |
| E2E-2 | 扫描 → dry-run 排除 → 执行 → 回撤               | 未变更文件 100% 恢复；已变更文件跳过报告；冲突有报告 | M1 硬门槛 |
| E2E-3 | 虚拟分类 → 固化 → 回撤                          | 文件恢复原位；`virtual_members` 恢复固化前状态       | M1 硬门槛 |
| E2E-4 | v1.1 录屏 1080p30 + 麦克风混音 → 文件入虚拟目录 | 可播放；10 分钟漂移 ≤100ms                           | v1.1      |
| E2E-5 | v1.1 关闭摄像头录制                             | 输出无摄像头轨道                                     | v1.1      |

**M2 验收必须包含 E2E-1。单模块功能完成不等于模块完成。**


## 6. 非功能约束

| 维度       | 约束                                                         | 验证            |
| ---------- | ------------------------------------------------------------ | --------------- |
| 平台       | Windows 10/11 首发阻塞。macOS 并行不阻塞。Linux X11 可用，Wayland 录屏（v1.1）标注实验性 | 发布 checklist  |
| 截图冷启动 | 热键到可框选 P95 ≤300ms（目标 ≤150ms），Windows 11 / 16GB / SSD 已启动后台 | 基准测试        |
| OCR        | 热进程 1080p 区域 P95 ≤2s；基准集字符准确率 ≥90%、行召回 ≥85% | M0 基准报告     |
| 安装包     | ≤30MB（不含 OCR 模型）；模型独立按需下载                     | 构建产物检查    |
| 崩溃恢复   | 文件整理中断可识别并回撤已执行部分；录屏（v1.1）保留 `.part.mp4` | 故障注入        |
| 隐私       | OCR 本地；索引不离开本机；无文件内容遥测；截图可单独标记不索引 | 审计 + 网络监控 |
| 可访问性   | 全局快捷键（`global-hotkey`，Tauri 生态，Windows 原生注册）；高 DPI；键盘可操作核心流程 | 手工测试        |

**安装包风险提前量**：Tauri v2 + SQLite FTS + `xcap` + `alvio-ocr`（ONNX Runtime 动态库需随包或运行时分发）+ `tiny-skia` + `cosmic-text`，30MB 较紧。M0 做依赖体积盘点，若超过 35MB，业务需确认放宽至 40MB 或评估 `pure-onnx-ocr`（无 ONNX Runtime 动态库）作为体积优先的 fallback。


## 7. 技术选型汇总

| 层           | 决策                                                         | 状态                                                         |
| ------------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| 主壳         | **Tauri v2**：文件整理面板、设置、历史素材列表               | 成熟                                                         |
| 截图编辑画布 | **`tiny-skia` + `cosmic-text` 软件渲染，独立进程 IPC 隔离，不走 WebView** | Mark Shot 已验证纯 Rust 软件渲染路线；Tauri WebView 做截图占用过高（约 210MB 物理内存，空闲 CPU 0，大头是 WebView2） |
| 截图捕获     | **`xcap`** 跨平台基础捕获；Wayland 降级提示                  | 可用                                                         |
| 文件索引     | 独立 Rust crate，**SQLite + FTS5**，增量索引（文件事件 debounce 300ms） | 成熟模式，Luma 等已验证                                      |
| OCR 主路径   | **`alvio-ocr`**（ONNX Runtime + PP-OCRv6，MIT）；子进程，空闲 5 分钟退出；模型按需下载或内嵌字典 | Windows 11 benchmark ~85ms/图；中文支持已验证                |
| OCR fallback | **`pure-onnx-ocr`**（纯 Rust，tract-onnx，无 C/C++）         | 备选路径，M0 对比                                            |
| 钉图窗口     | Tauri 无边框透明置顶窗口；鼠标穿透 `WS_EX_TRANSPARENT` / `tauri-plugin-wallpaper` Pin Mode | 可行                                                         |
| 全局快捷键   | **`global-hotkey`**（Tauri 生态，Windows 原生注册）          | 可用                                                         |
| 录屏（v1.1） | **`pinray-core`**（屏幕+系统音频）+ **`cpal`**（麦克风）+ **`nokhwa`**（摄像头）+ Media Foundation 编码；Camera 独立 source | Windows 路径可行，`FastCast` 为完整参考                      |

**禁止**：默认依赖 C/C++ FFI（`tesseract`/`leptess` 不进默认 feature）；截图编辑逻辑进 Tauri WebView；未验证 repo 作为主路径；将马赛克烘焙进 `original.png`。


## 8. 路线图

| 阶段            | 时间盒 | 交付物                                                       | 退出标准                                               |
| --------------- | ------ | ------------------------------------------------------------ | ------------------------------------------------------ |
| **M0 技术验证** | 3–4 周 | ① `tiny-skia`+`cosmic-text` 在 4K + 多层马赛克 + 大量矢量标注下的帧率/内存基准；② `alvio-ocr` vs `pure-onnx-ocr` 在真实截图样本上的中文准确率/延迟基准；③ 文件 dry-run + JSON journal + 回撤原型（含已变更文件跳过逻辑）；④ 三张数据模型 schema 冻结；⑤ 录屏四路 source 模型架构评审（Camera 挂载点预留）；⑥ 依赖体积盘点（30MB 是否现实） | 预研问题有数据答案；OCR 主路径由基准数据决定；范围重估 |
| **M1 文件整理** | 4–5 周 | A-1~A-5；虚拟/移动切换；固化与回撤；搜索                     | E2E-2、E2E-3 通过                                      |
| **M2 截图**     | 4–5 周 | B-1~B-6；OCR 主路径；截图自动入索引                          | E2E-1 通过                                             |
| **M3 首发准备** | 2–3 周 | Windows 安装包、崩溃恢复、隐私审计、onboarding               | 包体/冷启动/隐私达标                                   |
| **v1.1 录屏**   | 4–6 周 | C-1~C-6 完整                                                 | E2E-4、E2E-5 通过                                      |

**M0 后决策点**：若 `alvio-ocr` 的 ONNX Runtime 动态库使安装包超过 35MB 且业务不接受放宽，切换至 `pure-onnx-ocr`（纯 Rust，无 ONNX Runtime），以基准数据为准。若软件渲染在 4K 复杂标注下帧率 <30fps，M0 同步做 `wgpu` 局部 GPU spike，按数据选路。


## 9. 风险登记册

| 风险                              | 触发                               | 影响           | 缓解                                               | Owner |
| --------------------------------- | ---------------------------------- | -------------- | -------------------------------------------------- | ----- |
| 软件渲染复杂标注性能不足          | M0 帧率 <30fps 或内存超基线        | 截图编辑体验差 | M0 做 `wgpu` 局部 GPU spike，按数据选路            | 架构  |
| `alvio-ocr` 安装包体积超限        | 含 ONNX Runtime 动态库后 >35MB     | 分发受阻       | M0 体积盘点；fallback 到 `pure-onnx-ocr`           | 架构  |
| `cpal` + `pinray-core` 音画不同步 | v1.1 M0 混音原型 10min 漂移 >100ms | 录屏不可用     | v1.1 M0 必须完成混音同步验证；备选统一音频时钟方案 | 架构  |
| 用户感知不到跨模块价值            | E2E-1 未通过                       | 一体化定位失败 | E2E-1 为 M2 硬门槛；验收必须跨模块，不只验收单模块 | 产品  |
| 30MB 包体不现实                   | M0 盘点超 35MB                     | 分发需重估     | 业务确认放宽至 40MB 或切换 OCR 路径                | 产品  |
| Wayland 录屏（v1.1）不可用        | Linux 用户尝试失败                 | 口碑           | 文档标注实验性；产品内检测显式提示                 | 产品  |


## 10. 开放问题（M0 内必须回答）

1. `alvio-ocr` 的 ONNX Runtime 动态库在 Windows 安装包中的体积增量精确值？是否可裁剪？
2. 截图历史默认保留期；`layers.json` 清理策略的默认值。
3. 遥测是否仅崩溃报告？文件内容遥测是否可永久关闭且可审计？
4. M0 人力是否足以并行覆盖截图渲染、OCR 基准、回撤原型、录屏架构评审、体积盘点五个验证项？不足则拆两批，M0 延长至 5–6 周。
5. 录屏 v1.1 的 Windows 硬件编码路径：Media Foundation 直接调用 vs `windows-capture` 内置编码器，M0 给出基准对比。


**评审结论**：批准 M0 动工。动工前 gate 仅两项——M0 人力配置确认、`alvio-ocr` 的 ONNX Runtime 分发许可确认。数据模型冻结、OCR 基准报告、体积盘点、录屏架构评审均为 M0 交付物，不反过来作为动工前置条件。