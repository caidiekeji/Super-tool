# v0.8.0 — 把「只有前端」的窟窿逐个填上

本版不再新增界面，只补后端：原来 api-shim 里 20 个 missing() 全清零，另修了一批
「看起来能用、实际没接」的接口。

## 新接上的能力
- 右键菜单：注册/卸载 HKCU 注册表项 + 导出 .reg（资源管理器「用 DeskFlow 压缩视频」「打开 DeskFlow」）
- 独立视频压缩 vf：caps/pick/plan/start/cancel/reveal/open 全套，进度走 vf:compress
- 滚动长截图：用户滚动 → 360ms 定时抓同一区域 → 行签名对齐拼接 → 存图 + 进剪贴板
- 格子浮窗：把某个格子单独开成小窗口（可复用、可关闭）
- 自动更新：查 GitHub Releases 最新版 → 比对版本 → 下载 exe 并启动
- 录制链路：倒计时窗口（3 秒，可 Esc 取消）、录制 HUD（计时/暂停/停止）、暂停真生效（丢帧）
- 提醒到点：弹卡片窗口，remCurrent / remDismiss 真取数、真关闭
- 桌面层悬停：deskRects 上报矩形 + 120ms 轮询光标 → desk:hot 展开对应格子
- 文字贴图：pin_text 建文字卡片窗（复用 pin.html 的 kind=text）
- 文件拖放：WebView2 拿不到 File 路径，接 Tauri 的 drag-drop 事件合成 DOM drop，路径真实可读
- 归档：截图「更多 → 归档」现在真的写进分类/格子，目标列表来自真实数据

## 仍是缺口（不粉饰）
- 录制画面不含鼠标高亮/点击波纹（原版那层是渲染层合成，原生直出没有）
- seedDemo 演示数据仍是空操作

## v0.8.1
- 资源管理器右键菜单动作闭环：`DeskFlow.exe --compress "文件"` 启动后自动切到压缩页并带上该文件
