# 全局鼠标按键监听（录制期间用）
# Electron 拿不到全局鼠标事件，这里用 GetAsyncKeyState 以 ~16ms 轮询左右键，
# 只在"从未按下变成按下"的那一刻输出一行，主进程据此广播 rec:click。
# 输出格式：L 或 R（不带坐标，坐标由主进程取 screen.getCursorScreenPoint()，避免两套坐标系打架）。
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Name K -Namespace DeskFlow -MemberDefinition @'
[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
'@

$left = $false
$right = $false
while ($true) {
  $l = ([DeskFlow.K]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0
  $r = ([DeskFlow.K]::GetAsyncKeyState(0x02) -band 0x8000) -ne 0
  if ($l -and -not $left) { [Console]::Out.WriteLine('L'); [Console]::Out.Flush() }
  if ($r -and -not $right) { [Console]::Out.WriteLine('R'); [Console]::Out.Flush() }
  $left = $l
  $right = $r
  Start-Sleep -Milliseconds 16
}
