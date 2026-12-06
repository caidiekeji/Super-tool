# 构建说明

本仓库不在本地出安装包，所有 Windows 安装包都由 GitHub Actions 的 `windows-latest` 构建（自带上 MSVC / Windows SDK / NSIS，无需任何本地工具链）。

- 触发方式：push 到 `main`，或在 Actions 页手动 `Run workflow`
- 产物：`DeskFlow-Setup-<version>-x64.exe`（Artifacts → DeskFlow-Setup-windows-x64）

本地只跑单元测试：`npm install && npm test`。

## 视频压缩依赖

v1.15.0 起安装包里带一份 Windows x64 的 `ffmpeg.exe`（`assets/ffmpeg/ffmpeg.exe`，GPL 构建，约 62 MB）。
electron-builder 通过 `extraResources` 把它复制到 `<安装目录>/resources/ffmpeg/`；构建机如果缺少这个文件，
打出来的包不会有压缩功能（界面会明确提示"压缩组件不可用"）。来源与许可见 `assets/ffmpeg/README.txt`。

这个 64MB 的二进制**不入库**：构建前执行 `node tools/fetch-ffmpeg.js`，从
`@ffmpeg-installer/win32-x64@4.1.0` 拉取并校验 SHA-256（已比对与本地文件逐字节一致）。

开发期在 Linux/macOS 上直接使用系统 `ffmpeg`，也可以用 `DESKFLOW_FFMPEG=/path/to/ffmpeg` 指定。
