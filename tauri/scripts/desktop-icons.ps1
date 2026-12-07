# DeskFlow 桌面图标层开关
# 作用：隐藏 / 恢复 Windows 桌面上的原生图标列表（SysListView32）。
# 为什么要它：格子只是"入口层"，如果桌面图标还全在，用户看到的桌面根本没变化。
#   真正像 Fences / 桌面整理软件那样"桌面变干净"，就得先隐藏原生图标，再由格子统一呈现。
# 注意：只改视图可见性，不动任何文件；应用退出 / 关闭桌面层时会自动恢复。
param([ValidateSet('hide', 'show', 'query')][string]$Mode = 'query')

$ErrorActionPreference = 'Stop'

Add-Type -Namespace DeskFlow -Name Shell -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);
[DllImport("user32.dll")]
public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")]
public static extern bool IsWindowVisible(IntPtr hWnd);
'@

function Get-DesktopList {
  $progman = [DeskFlow.Shell]::FindWindow('Progman', $null)
  $defview = [IntPtr]::Zero
  if ($progman -ne [IntPtr]::Zero) {
    $defview = [DeskFlow.Shell]::FindWindowEx($progman, [IntPtr]::Zero, 'SHELLDLL_DefView', $null)
  }
  if ($defview -eq [IntPtr]::Zero) {
    $worker = [IntPtr]::Zero
    while ($true) {
      $worker = [DeskFlow.Shell]::FindWindowEx([IntPtr]::Zero, $worker, 'WorkerW', $null)
      if ($worker -eq [IntPtr]::Zero) { break }
      $dv = [DeskFlow.Shell]::FindWindowEx($worker, [IntPtr]::Zero, 'SHELLDLL_DefView', $null)
      if ($dv -ne [IntPtr]::Zero) { $defview = $dv; break }
    }
  }
  if ($defview -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
  $list = [DeskFlow.Shell]::FindWindowEx($defview, [IntPtr]::Zero, 'SysListView32', 'FolderView')
  if ($list -eq [IntPtr]::Zero) {
    $list = [DeskFlow.Shell]::FindWindowEx($defview, [IntPtr]::Zero, 'SysListView32', $null)
  }
  return $list
}

$list = Get-DesktopList
if ($list -eq [IntPtr]::Zero) {
  Write-Output 'ERR desktop-list-not-found'
  exit 1
}

if ($Mode -eq 'query') {
  if ([DeskFlow.Shell]::IsWindowVisible($list)) { Write-Output 'visible' } else { Write-Output 'hidden' }
  exit 0
}

if ($Mode -eq 'hide') {
  [DeskFlow.Shell]::ShowWindow($list, 0) | Out-Null
} else {
  [DeskFlow.Shell]::ShowWindow($list, 5) | Out-Null
}
Start-Sleep -Milliseconds 60
if ([DeskFlow.Shell]::IsWindowVisible($list)) { Write-Output 'visible' } else { Write-Output 'hidden' }
