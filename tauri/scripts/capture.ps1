# DeskFlow 物理像素抓屏（GDI BitBlt）
# 为什么不用 Electron desktopCapturer 直接出图：
#   desktopCapturer 走 Chromium 的抓屏管线，缩略图会被再缩放/再编码，在 200% DPI 的多屏机器上
#   出现过"截图里出现另一个桌面 / 任务栏重复一行 / 边缘错位"的现象。这里直接用 GDI 按物理像素
#   CopyFromScreen，取到的就是屏幕缓冲区本身，尺寸与位置一对一，不会二次缩放。
# 参数全部是物理像素坐标（调用方已按 scaleFactor 换算）。
param(
  [Parameter(Mandatory = $true)][int]$X,
  [Parameter(Mandatory = $true)][int]$Y,
  [Parameter(Mandatory = $true)][int]$W,
  [Parameter(Mandatory = $true)][int]$H,
  [Parameter(Mandatory = $true)][string]$Out
)

$ErrorActionPreference = 'Stop'

# 不声明 DPI 感知的话，进程坐标会被系统虚拟化（150%/200% 缩放时拿到的是逻辑坐标），抓偏一整块
Add-Type -Name Dpi -Namespace DeskFlow -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
'@
try { [DeskFlow.Dpi]::SetProcessDpiAwarenessContext([IntPtr]-4) | Out-Null } catch { }
try { [DeskFlow.Dpi]::SetProcessDPIAware() | Out-Null } catch { }

Add-Type -AssemblyName System.Drawing

if ($W -lt 2 -or $H -lt 2) { throw "bad size $W x $H" }

$bmp = New-Object System.Drawing.Bitmap($W, $H, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($X, $Y, 0, 0, (New-Object System.Drawing.Size($W, $H)), [System.Drawing.CopyPixelOperation]::SourceCopy)
$g.Dispose()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

Write-Output ("OK {0} {1}" -f $W, $H)
