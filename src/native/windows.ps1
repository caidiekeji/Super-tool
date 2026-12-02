param([int]$ExcludePid = 0)

# 枚举可见的顶层窗口及其屏幕矩形（物理像素）。
# 输出一行 JSON 数组；失败时输出 []，调用方按“无窗口识别”降级。
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public class DeskFlowWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT rect, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttributeInt(IntPtr hWnd, int attr, out int value, int size);

  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
'@

# Per-Monitor V2，保证拿到的是物理像素，和抓屏坐标一致
try { [DeskFlowWin]::SetProcessDpiAwarenessContext([IntPtr]-4) | Out-Null } catch {}

$skipClass = @(
  'Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow', 'ApplicationManager_DesktopShellWindow',
  'MultitaskingViewFrame', 'ForegroundStaging', 'XamlExplorerHostIslandWindow'
)

$items = New-Object System.Collections.ArrayList
$hWnd = [DeskFlowWin]::GetTopWindow([IntPtr]::Zero)
$guard = 0
while ($hWnd -ne [IntPtr]::Zero -and $guard -lt 4000) {
  $guard++
  $next = [DeskFlowWin]::GetWindow($hWnd, 2) # GW_HWNDNEXT，按 Z 序从顶到底

  if ([DeskFlowWin]::IsWindowVisible($hWnd) -and -not [DeskFlowWin]::IsIconic($hWnd)) {
    $titleLen = [DeskFlowWin]::GetWindowTextLength($hWnd)
    if ($titleLen -gt 0) {
      $sbTitle = New-Object System.Text.StringBuilder ($titleLen + 1)
      [DeskFlowWin]::GetWindowText($hWnd, $sbTitle, $sbTitle.Capacity) | Out-Null
      $title = $sbTitle.ToString()

      $sbClass = New-Object System.Text.StringBuilder 256
      [DeskFlowWin]::GetClassName($hWnd, $sbClass, 256) | Out-Null
      $cls = $sbClass.ToString()

      $exStyle = [DeskFlowWin]::GetWindowLong($hWnd, -20)
      $cloaked = 0
      [DeskFlowWin]::DwmGetWindowAttributeInt($hWnd, 14, [ref]$cloaked, 4) | Out-Null

      $skip = $skipClass -contains $cls
      if (($exStyle -band 0x00000080) -ne 0) { $skip = $true } # WS_EX_TOOLWINDOW
      if ($cloaked -ne 0) { $skip = $true }

      [uint32]$pidValue = 0
      [DeskFlowWin]::GetWindowThreadProcessId($hWnd, [ref]$pidValue) | Out-Null
      if ($ExcludePid -gt 0 -and $pidValue -eq $ExcludePid) { $skip = $true }

      if (-not $skip) {
        $rect = New-Object 'DeskFlowWin+RECT'
        $dwm = [DeskFlowWin]::DwmGetWindowAttribute($hWnd, 9, [ref]$rect, 16) # DWMWA_EXTENDED_FRAME_BOUNDS
        if ($dwm -ne 0) { [DeskFlowWin]::GetWindowRect($hWnd, [ref]$rect) | Out-Null }

        $w = $rect.Right - $rect.Left
        $h = $rect.Bottom - $rect.Top
        if ($w -ge 60 -and $h -ge 40) {
          $items.Add([pscustomobject]@{
            hwnd  = [int64]$hWnd
            pid   = [int]$pidValue
            x     = [int]$rect.Left
            y     = [int]$rect.Top
            w     = [int]$w
            h     = [int]$h
            title = [string]$title
            cls   = [string]$cls
          }) | Out-Null
        }
      }
    }
  }
  $hWnd = $next
}

@($items) | ConvertTo-Json -Compress -Depth 3
