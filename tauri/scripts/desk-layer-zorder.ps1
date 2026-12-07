# 把 DeskFlow 的桌面层窗口压到"桌面那一层"（紧贴 Progman/WorkerW 之上，所有普通窗口之下）
# 为什么需要：普通无边框窗口会被系统当成普通应用窗口 —— 你一打开浏览器/微信，格子就被盖住；
#   反过来它又可能压住别的程序。DeskBox 的做法是让窗口物理上停在桌面层（z 序上第一个"外来窗口"是
#   Progman/WorkerW），这里照同一思路做：SetWindowPos(我们的窗口, 桌面宿主窗口, ...) 插到宿主正上方。
param([Parameter(Mandatory = $true)][long]$Hwnd)

$ErrorActionPreference = 'Stop'

Add-Type -Namespace DeskFlowZ -Name Shell -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);
[DllImport("user32.dll", SetLastError = true)]
public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
'@

$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_NOACTIVATE = 0x0010
$SWP_NOOWNERZORDER = 0x0200

function Find-DesktopHost {
  $progman = [DeskFlowZ.Shell]::FindWindow('Progman', $null)
  if ($progman -ne [IntPtr]::Zero) {
    $dv = [DeskFlowZ.Shell]::FindWindowEx($progman, [IntPtr]::Zero, 'SHELLDLL_DefView', $null)
    if ($dv -ne [IntPtr]::Zero) { return $progman }
  }
  # 壁纸幻灯片/某些主题会把 DefView 挪到某个 WorkerW 下
  $worker = [IntPtr]::Zero
  while ($true) {
    $worker = [DeskFlowZ.Shell]::FindWindowEx([IntPtr]::Zero, $worker, 'WorkerW', $null)
    if ($worker -eq [IntPtr]::Zero) { break }
    $dv = [DeskFlowZ.Shell]::FindWindowEx($worker, [IntPtr]::Zero, 'SHELLDLL_DefView', $null)
    if ($dv -ne [IntPtr]::Zero) { return $worker }
  }
  return $progman
}

$host_ = Find-DesktopHost
if ($host_ -eq [IntPtr]::Zero) {
  Write-Output 'ERR no-desktop-host'
  exit 1
}

$ok = [DeskFlowZ.Shell]::SetWindowPos([IntPtr]$Hwnd, $host_, 0, 0, 0, 0, ($SWP_NOSIZE -bor $SWP_NOMOVE -bor $SWP_NOACTIVATE -bor $SWP_NOOWNERZORDER))
if ($ok) { Write-Output 'ok' } else { Write-Output 'ERR setwindowpos-failed' }
