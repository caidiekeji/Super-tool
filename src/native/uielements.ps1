param([int]$X = 0, [int]$Y = 0, [int]$Max = 5)

# 取某个屏幕坐标下、由内到外的 UI 元素矩形（物理像素）。
# 用于截图时的"元素级吸附"：和窗口级识别互补，能贴住按钮、输入框、表格这类控件。
# 失败或该位置没有可枚举元素时输出 []，调用方按"没有元素识别"降级。

$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class DeskFlowDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
'@

# Per-Monitor V2：UIA 返回的 BoundingRectangle 才会是物理像素，和抓屏坐标对齐
try { [DeskFlowDpi]::SetProcessDpiAwarenessContext([IntPtr]-4) | Out-Null } catch {}

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

$items = New-Object System.Collections.ArrayList
try {
  $pt = New-Object System.Windows.Point ([double]$X), ([double]$Y)
  $el = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $guard = 0
  while ($null -ne $el -and $guard -lt $Max) {
    $guard++
    $r = $el.Current.BoundingRectangle
    if (-not $r.IsEmpty -and $r.Width -ge 8 -and $r.Height -ge 8) {
      $items.Add([pscustomobject]@{
        x    = [int][math]::Round($r.X)
        y    = [int][math]::Round($r.Y)
        w    = [int][math]::Round($r.Width)
        h    = [int][math]::Round($r.Height)
        name = [string]$el.Current.Name
        type = [string]$el.Current.ControlType.ProgrammaticName
      }) | Out-Null
    }
    $el = $walker.GetParent($el)
  }
} catch { }

if ($items.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($items) -Compress -Depth 3 }
