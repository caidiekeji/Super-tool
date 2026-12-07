param(
  [string]$ImagePath = '',
  [switch]$Probe
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

function Write-JsonResult($obj) {
  $json = $obj | ConvertTo-Json -Depth 12 -Compress
  [Console]::Out.Write($json)
  exit 0
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

  [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]

  function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
  }

  if ($Probe) {
    $engines = @()
    foreach ($lang in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
      $engines += @{ tag = $lang.LanguageTag; name = $lang.DisplayName }
    }
    $active = $null
    try {
      $active = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    } catch {}
    Write-JsonResult @{
      ok       = ($null -ne $active)
      probe    = $true
      engines  = $engines
      activeTag = if ($active) { $active.RecognizerLanguage.LanguageTag } else { $null }
      maxDim   = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
      detail   = if ($null -eq $active) { '系统无可用 OCR 语言，需在 Windows 设置 → 语言 → 可选功能中安装“光学字符识别”' } else { '' }
    }
  }

  if (-not $ImagePath) {
    Write-JsonResult @{ ok = $false; error = 'NO_IMAGE'; detail = '未提供 -ImagePath' }
  }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $engine = $null
  foreach ($tag in @('zh-Hans-CN', 'zh-Hans', 'zh-CN')) {
    try {
      $lang = New-Object Windows.Globalization.Language $tag
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
      if ($engine) { break }
    } catch {}
  }
  if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $engine) {
    Write-JsonResult @{ ok = $false; error = 'NO_OCR_ENGINE'; detail = '系统未安装可用的 OCR 语言包（Windows 设置 → 语言 → 可选功能 → 添加“光学字符识别”中文/英文）' }
  }

  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

  $lines = @()
  foreach ($line in $result.Lines) {
    $xs = @(); $ys = @(); $xe = @(); $ye = @()
    $words = @()
    foreach ($w in $line.Words) {
      $r = $w.BoundingRect
      $xs += $r.X; $ys += $r.Y; $xe += ($r.X + $r.Width); $ye += ($r.Y + $r.Height)
      $words += @{ text = $w.Text; bbox = @([math]::Round($r.X, 1), [math]::Round($r.Y, 1), [math]::Round($r.Width, 1), [math]::Round($r.Height, 1)) }
    }
    if ($xs.Count -gt 0) {
      $x = ($xs | Measure-Object -Minimum).Minimum
      $y = ($ys | Measure-Object -Minimum).Minimum
      $x2 = ($xe | Measure-Object -Maximum).Maximum
      $y2 = ($ye | Measure-Object -Maximum).Maximum
      $bbox = @([math]::Round($x, 1), [math]::Round($y, 1), [math]::Round(($x2 - $x), 1), [math]::Round(($y2 - $y), 1))
    } else { $bbox = @(0, 0, 0, 0) }
    $lines += @{ text = $line.Text; bbox = $bbox; words = $words }
  }

  $allText = ($lines | ForEach-Object { $_.text }) -join "`n"

  Write-JsonResult @{
    ok          = $true
    engine      = 'Windows.Media.Ocr (WinRT)'
    languageTag = $engine.RecognizerLanguage.LanguageTag
    width       = $decoder.PixelWidth
    height      = $decoder.PixelHeight
    text        = $allText
    lines       = $lines
  }
}
catch {
  Write-JsonResult @{ ok = $false; error = 'OCR_FAILED'; detail = $_.Exception.Message }
}
