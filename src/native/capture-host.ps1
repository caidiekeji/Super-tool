# DeskFlow 常驻抓屏宿主（PowerShell）
# 为什么常驻：每次截图都新起一个 powershell.exe，光进程启动 + Add-Type + System.Drawing 装载
# 就要 300~700ms（冷启动更久），这是"截图慢 1~2 秒"的最大来源。
# 这里常驻一个进程，只做 BitBlt + 存 PNG，单次抓屏降到几十毫秒。
# 协议：stdin 每行 "X Y W H OUT"；stdout 回 "OK W H" 或 "ERR msg"；"QUIT" 退出。
param()

$ErrorActionPreference = 'Stop'

Add-Type -Name Dpi -Namespace DeskFlow -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
'@
try { [DeskFlow.Dpi]::SetProcessDpiAwarenessContext([IntPtr]-4) | Out-Null } catch { }
try { [DeskFlow.Dpi]::SetProcessDPIAware() | Out-Null } catch { }

Add-Type -AssemblyName System.Drawing

# 预热一次 GDI+，避免第一次截图还要现装载
try {
  $probe = New-Object System.Drawing.Bitmap(4, 4)
  $probe.Dispose()
} catch { }

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  if ($line -eq 'QUIT') { break }
  try {
    $p = $line -split '\s+'
    if ($p.Count -lt 5) { throw "bad args: $line" }
    $x = [int]$p[0]
    $y = [int]$p[1]
    $w = [int]$p[2]
    $h = [int]$p[3]
    $out = $p[4]
    if ($w -lt 2 -or $h -lt 2) { throw "bad size $w x $h" }
    $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)), [System.Drawing.CopyPixelOperation]::SourceCopy)
    $g.Dispose()
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    [Console]::Out.WriteLine("OK $w $h")
  } catch {
    $msg = $_.Exception.Message -replace "[\r\n]+", ' '
    [Console]::Out.WriteLine("ERR $msg")
  }
  [Console]::Out.Flush()
}
