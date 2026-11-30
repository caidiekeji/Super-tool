# 构建说明

本仓库不在本地出安装包，所有 Windows 安装包都由 GitHub Actions 的 `windows-latest` 构建（自带上 MSVC / Windows SDK / NSIS，无需任何本地工具链）。

- 触发方式：push 到 `main`，或在 Actions 页手动 `Run workflow`
- 产物：`DeskFlow-Setup-<version>-x64.exe`（Artifacts → DeskFlow-Setup-windows-x64）

本地只跑单元测试：`npm install && npm test`。
