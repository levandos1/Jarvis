# Installs the bundled Russian Piper voice (ru_RU-jarvis-medium) into Jarvis's data folder.
# Usage:
#   powershell -ExecutionPolicy Bypass -File voice\install-piper.ps1
#   powershell -ExecutionPolicy Bypass -File voice\install-piper.ps1 -DataDir "C:\custom\Jarvis"
param(
  [string]$DataDir = (Join-Path $env:APPDATA 'Jarvis')
)
$ErrorActionPreference = 'Stop'

$srcDir = Join-Path $PSScriptRoot 'piper'
$srcOnnx = Join-Path $srcDir 'ru_RU-jarvis-medium.onnx'
$srcJson = Join-Path $srcDir 'ru_RU-jarvis-medium.onnx.json'

if (-not (Test-Path -LiteralPath $srcOnnx -PathType Leaf)) {
  throw "Missing Piper model: $srcOnnx"
}
if (-not (Test-Path -LiteralPath $srcJson -PathType Leaf)) {
  throw "Missing Piper config: $srcJson"
}

$voicesDir = Join-Path $DataDir 'models\tts\voices'
New-Item -ItemType Directory -Force -Path $voicesDir | Out-Null

$dstOnnx = Join-Path $voicesDir 'ru_RU-jarvis-medium.onnx'
$dstJson = Join-Path $voicesDir 'ru_RU-jarvis-medium.onnx.json'
Copy-Item -LiteralPath $srcOnnx -Destination $dstOnnx -Force
Copy-Item -LiteralPath $srcJson -Destination $dstJson -Force

# Clean up removed legacy Russian Piper voices if present
foreach ($old in @('ru_RU-denis-medium', 'ru_RU-dmitri-medium', 'ru_RU-ruslan-medium', 'ru_RU-irina-medium')) {
  foreach ($ext in @('.onnx', '.onnx.json')) {
    $oldPath = Join-Path $voicesDir ($old + $ext)
    if (Test-Path -LiteralPath $oldPath) {
      Remove-Item -LiteralPath $oldPath -Force
    }
  }
}

$size = (Get-Item -LiteralPath $dstOnnx).Length
if ($size -le 50MB) {
  throw "Copied Piper model is unexpectedly small ($size bytes): $dstOnnx"
}

# PowerShell 5.1 ConvertFrom-Json is case-insensitive and fails on phoneme_id_map keys like 'x' and 'X'.
Add-Type -AssemblyName System.Web.Extensions
$js = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$cfg = $js.DeserializeObject((Get-Content -LiteralPath $dstJson -Raw -Encoding UTF8))
$badKeys = @($cfg['phoneme_id_map'].Keys | Where-Object { $_.Length -ne 1 })
if ($badKeys.Count -gt 0) {
  throw "Invalid phoneme_id_map: found $($badKeys.Count) multi-codepoint keys in $dstJson"
}

Write-Host ("Installed Piper voice ru_RU-jarvis-medium ({0:N1} MB) -> {1}" -f ($size / 1MB), $voicesDir)
