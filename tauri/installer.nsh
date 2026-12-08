; DeskFlow NSIS 安装钩子
;
; 背景：DeskFlow 关闭主窗口只是隐藏到托盘（closeToTray），进程仍在后台常驻。
; NSIS 默认模板检测到程序"正在运行"后靠发窗口消息请它退出，我们的窗口收到消息
; 只 hide 不退出，于是 installer 以为已终止、继续复制文件，结果
; deskflow-tauri.exe 仍被占用 → "无法打开要写入的文件" → 装到一半失败。
;
; 这里在复制文件之前直接 taskkill /T，连子进程一起结束，不依赖窗口消息。
; 128 表示本来就没有这个进程（全新安装），属于正常情况，不提示用户。

!macro NSIS_HOOK_PREINSTALL
  DetailPrint "正在结束旧版本 DeskFlow 进程..."
  nsExec::Exec 'taskkill /F /IM deskflow-tauri.exe /T'
  Pop $0
  ; 留一点时间让系统释放文件句柄，否则紧接着写入仍可能失败
  Sleep 800
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "正在结束 DeskFlow 进程..."
  nsExec::Exec 'taskkill /F /IM deskflow-tauri.exe /T'
  Pop $0
  Sleep 800
!macroend
