# Installs the local F5-TTS_RUSSIAN v2 (+ RUAccent) voice engine for Jarvis.
# Downloads the official public checkpoint from HuggingFace and verifies SHA-256.
# Usage:
#   powershell -ExecutionPolicy Bypass -File voice\install-f5.ps1
#   powershell -ExecutionPolicy Bypass -File voice\install-f5.ps1 -Dev
#   powershell -ExecutionPolicy Bypass -File voice\install-f5.ps1 -Cuda cu128 -SkipWarmup
param(
  [string]$DataDir = (Join-Path $env:APPDATA 'Jarvis'),
  [switch]$Dev,
  [ValidateSet('auto', 'cu128', 'cu124', 'cpu')]
  [string]$Cuda = 'auto',
  [string]$PythonPath = '',
  [switch]$AllowPythonDownload,
  [switch]$NoPythonDownload,
  [switch]$SkipPiper,
  [switch]$SkipWarmup,
  [switch]$SkipModelCheck
)
$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2 + 1.3 in Windows PowerShell 5.1 (12288 = Tls13)
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 12288

# Inherit Windows system proxy if env vars are not already set
if (-not $env:HTTPS_PROXY -and -not $env:HTTP_PROXY) {
  try {
    $ieKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    $ie = Get-ItemProperty -LiteralPath $ieKey -ErrorAction SilentlyContinue
    if ($ie -and $ie.ProxyEnable -eq 1 -and $ie.ProxyServer) {
      $proxy = [string]$ie.ProxyServer
      if ($proxy -notmatch '=') {
        if ($proxy -notmatch '^https?://') { $proxy = "http://$proxy" }
        $env:HTTP_PROXY = $proxy
        $env:HTTPS_PROXY = $proxy
      }
    }
  } catch {}
}

function Emit-Stage([int]$Pct, [string]$Text) {
  Write-Host "@@STAGE $Pct $Text"
}

function Join-ProcArgs([string[]]$ArgList) {
  return ($ArgList | ForEach-Object {
    if ($_ -eq '' -or $_ -match '[\s"]') {
      '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
    } else {
      $_
    }
  }) -join ' '
}

# PowerShell 5.1 turns stderr warnings from native commands redirected with 2>$null into
# terminating NativeCommandError exceptions when $ErrorActionPreference = 'Stop' (for example,
# PyTorch's tensor_numpy.cpp:81 UserWarning before numpy is installed). Capturing via Process avoids that.
function Invoke-NativeCapture([string]$Exe, [string[]]$ProcArgs) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = Join-ProcArgs $ProcArgs
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  try {
    [void]$proc.Start()
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $proc.WaitForExit()
    $stdout = $outTask.GetAwaiter().GetResult()
    $stderr = $errTask.GetAwaiter().GetResult()
    $code = $proc.ExitCode
  } finally {
    $proc.Dispose()
  }
  return [PSCustomObject]@{ ExitCode = $code; StdOut = $stdout; StdErr = $stderr }
}

$F5Url = 'https://huggingface.co/Misha24-10/F5-TTS_RUSSIAN/resolve/main/F5TTS_v1_Base_v2/model_last_inference.safetensors'
$F5Sha256 = 'F11E788C8D2D86B8D6E3E2E7A12C583932D2494B015B544793C1924360B474D3'
$UvZipUrl = 'https://github.com/astral-sh/uv/releases/download/0.6.14/uv-x86_64-pc-windows-msvc.zip'

$src = $PSScriptRoot

# 1. Install bundled Piper voice unless skipped
$piperInstaller = Join-Path $src 'install-piper.ps1'
$piperModel = Join-Path $src 'piper\ru_RU-jarvis-medium.onnx'
if (-not $SkipPiper -and (Test-Path -LiteralPath $piperInstaller) -and (Test-Path -LiteralPath $piperModel)) {
  & $piperInstaller -DataDir $DataDir
}

# 2. Target layout
if ($Dev) {
  $dst = $src
  $venv = Join-Path $dst '.venv'
} else {
  $dst = Join-Path $DataDir 'clone'
  $venv = Join-Path $dst 'venv'
  New-Item -ItemType Directory -Force -Path $dst, (Join-Path $dst 'f5_ru'), (Join-Path $dst 'refs') | Out-Null
  Copy-Item -LiteralPath (Join-Path $src 'f5_server.py') -Destination (Join-Path $dst 'f5_server.py') -Force
  Copy-Item -LiteralPath (Join-Path $src 'pronunciation.json') -Destination (Join-Path $dst 'pronunciation.json') -Force
  Copy-Item -LiteralPath (Join-Path $src 'f5_ru\vocab.txt') -Destination (Join-Path $dst 'f5_ru\vocab.txt') -Force

  $refDir = Join-Path $src 'ref'
  if (-not (Test-Path -LiteralPath (Join-Path $refDir 'ref_01.wav'))) {
    $refDir = Join-Path $src 'dataset'
  }
  Copy-Item -LiteralPath (Join-Path $refDir 'ref_01.wav') -Destination (Join-Path $dst 'refs\ref_01.wav') -Force
  Copy-Item -LiteralPath (Join-Path $refDir 'metadata.json') -Destination (Join-Path $dst 'refs\metadata.json') -Force

  # Keep the entire F5 installation and all caches self-contained inside %APPDATA%\Jarvis\clone
  $cacheRoot = Join-Path $dst '.cache'
  $hfHome = Join-Path $cacheRoot 'huggingface'
  $hfHub = Join-Path $hfHome 'hub'
  $torchHome = Join-Path $cacheRoot 'torch'
  New-Item -ItemType Directory -Force -Path $hfHub, $torchHome | Out-Null
  $env:UV_PYTHON_INSTALL_DIR = Join-Path $dst '.python'
  $env:UV_CACHE_DIR = Join-Path $dst '.uv-cache'
  $env:HF_HOME = $hfHome
  $env:HUGGINGFACE_HUB_CACHE = $hfHub
  $env:TORCH_HOME = $torchHome
  $env:XDG_CACHE_HOME = $cacheRoot
}

function Test-CompatiblePython([string]$Exe) {
  if (-not $Exe -or -not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $false }
  if ($Exe -match '\\Microsoft\\WindowsApps\\') { return $false }
  try {
    $res = Invoke-NativeCapture $Exe @('-c', "import sys, platform; ok = (sys.version_info[0]==3 and 10<=sys.version_info[1]<=12 and platform.architecture()[0]=='64bit'); sys.exit(0 if ok else 1)")
    return ($res.ExitCode -eq 0)
  } catch {
    return $false
  }
}

function Find-CompatibleSystemPython {
  $candidates = New-Object System.Collections.Generic.List[string]
  $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
  if ($pyLauncher) {
    try {
      $pyRes = Invoke-NativeCapture $pyLauncher.Source @('-0p')
      $lines = $pyRes.StdOut -split "`r?`n"
      foreach ($line in $lines) {
        if ($line -match '([A-Za-z]:\\.*?python\.exe)\s*$') {
          $p = $matches[1].Trim()
          if ($p -notmatch '\\Microsoft\\WindowsApps\\') { $candidates.Add($p) }
        }
      }
    } catch {}
  }
  foreach ($cmd in @('python', 'python3')) {
    $found = Get-Command $cmd -All -ErrorAction SilentlyContinue
    foreach ($f in $found) {
      if ($f.Source -and $f.Source -notmatch '\\Microsoft\\WindowsApps\\') {
        $candidates.Add($f.Source)
      }
    }
  }
  $best = $null
  $bestScore = 9999
  $seen = @{}
  foreach ($c in $candidates) {
    $key = $c.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    if (-not (Test-CompatiblePython $c)) { continue }
    $verRes = Invoke-NativeCapture $c @('-c', "import sys; print(sys.version_info[1])")
    $verRaw = ($verRes.StdOut -split "`r?`n" | Select-Object -First 1)
    $minor = 0
    [void][int]::TryParse([string]$verRaw, [ref]$minor)
    $score = switch ($minor) { 11 { 0 } 12 { 1 } 10 { 2 } default { 9 } }
    if ($score -lt $bestScore) {
      $bestScore = $score
      $best = $c
    }
  }
  return $best
}

# 3. Download F5-TTS_RUSSIAN v2 checkpoint atomically with SHA-256 verification
$ckptDir = Join-Path $dst 'f5_ru'
$ckptPath = Join-Path $ckptDir 'model_v2.safetensors'
New-Item -ItemType Directory -Force -Path $ckptDir | Out-Null

$needDownload = $true
if (Test-Path -LiteralPath $ckptPath -PathType Leaf) {
  if ($SkipModelCheck) {
    Write-Host "F5 checkpoint pre-verified by caller: $ckptPath"
    $needDownload = $false
  } else {
    $existingHash = (Get-FileHash -LiteralPath $ckptPath -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($existingHash -eq $F5Sha256) {
      Write-Host "F5 checkpoint already present and verified: $ckptPath"
      $needDownload = $false
    } else {
      Write-Warning "Existing F5 checkpoint hash mismatch ($existingHash); re-downloading."
    }
  }
}

if ($needDownload) {
  Emit-Stage 5 'Downloading F5-TTS v2 checkpoint (1.26 GB)...'
  $partPath = "$ckptPath.part"
  if (Test-Path -LiteralPath $partPath) { Remove-Item -LiteralPath $partPath -Force }
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & $curl.Source -L --fail --retry 3 -o $partPath $F5Url
    if ($LASTEXITCODE -ne 0) {
      if (Test-Path -LiteralPath $partPath) { Remove-Item -LiteralPath $partPath -Force }
      throw "curl download failed with exit code $LASTEXITCODE"
    }
  } else {
    Invoke-WebRequest -Uri $F5Url -OutFile $partPath -UseBasicParsing
  }
  $gotHash = (Get-FileHash -LiteralPath $partPath -Algorithm SHA256).Hash.ToUpperInvariant()
  if ($gotHash -ne $F5Sha256) {
    Remove-Item -LiteralPath $partPath -Force
    throw "F5 checkpoint SHA-256 mismatch! Expected $F5Sha256, got $gotHash"
  }
  Move-Item -LiteralPath $partPath -Destination $ckptPath -Force
  Write-Host "Verified and saved F5 checkpoint: $ckptPath"
}

# 4. Resolve or install uv directly from zip archive
Emit-Stage 38 'Preparing uv and Python 3.11...'
$uv = $null
foreach ($cand in @(
  (Join-Path $src '.tools\uv.exe'),
  (Join-Path $dst '.tools\uv.exe')
)) {
  if (Test-Path -LiteralPath $cand -PathType Leaf) { $uv = $cand; break }
}
if (-not $uv) {
  $cmd = Get-Command uv -ErrorAction SilentlyContinue
  if ($cmd) { $uv = $cmd.Source }
}
if (-not $uv) {
  Write-Host "Downloading uv package manager..."
  $uvTools = Join-Path $dst '.tools'
  $uvZip = Join-Path $uvTools 'uv.zip'
  New-Item -ItemType Directory -Force -Path $uvTools | Out-Null
  if (Test-Path -LiteralPath $uvZip) { Remove-Item -LiteralPath $uvZip -Force }
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & $curl.Source -L --fail --retry 3 -o $uvZip $UvZipUrl
    if ($LASTEXITCODE -ne 0) {
      if (Test-Path -LiteralPath $uvZip) { Remove-Item -LiteralPath $uvZip -Force }
      throw "uv download failed with exit code $LASTEXITCODE"
    }
  } else {
    Invoke-WebRequest -Uri $UvZipUrl -OutFile $uvZip -UseBasicParsing
  }
  $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
  & $tarExe -xf $uvZip -C $uvTools
  if ($LASTEXITCODE -ne 0) { throw "tar failed to extract uv.zip (exit $LASTEXITCODE)" }
  Remove-Item -LiteralPath $uvZip -Force -ErrorAction SilentlyContinue
  $foundUv = Get-ChildItem -LiteralPath $uvTools -Filter 'uv.exe' -Recurse -File | Select-Object -First 1
  if (-not $foundUv) { throw "uv installation failed: uv.exe not found inside $uvTools" }
  $targetUv = Join-Path $uvTools 'uv.exe'
  if ($foundUv.FullName -ne $targetUv) {
    Move-Item -LiteralPath $foundUv.FullName -Destination $targetUv -Force
  }
  $uv = $targetUv
}
Write-Host "Using uv: $uv"

# uv >= 0.14 replaced --native-tls with --system-certs; detect the supported flag dynamically.
$uvHelpRes = Invoke-NativeCapture $uv @('--help')
$uvHelp = $uvHelpRes.StdOut + "`n" + $uvHelpRes.StdErr
$uvTlsArgs = @()
if ($uvHelp -match '--system-certs') {
  $uvTlsArgs = @('--system-certs')
} elseif ($uvHelp -match '--native-tls') {
  $uvTlsArgs = @('--native-tls')
}

function Invoke-ProcessWithHeartbeat(
  [string]$Exe,
  [string[]]$ProcArgs,
  [string]$Label,
  [int]$StagePct = 0,
  [string]$StageText = ''
) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = Join-ProcArgs $ProcArgs
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()

  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()
  $sw = [Diagnostics.Stopwatch]::StartNew()

  while (-not $proc.WaitForExit(4000)) {
    if ($StagePct -gt 0 -and $StageText) {
      $elapsed = [int]$sw.Elapsed.TotalSeconds
      Emit-Stage $StagePct "$StageText ($elapsed с)..."
    }
  }

  $stdout = $outTask.GetAwaiter().GetResult()
  $stderr = $errTask.GetAwaiter().GetResult()
  $code = $proc.ExitCode
  $proc.Dispose()

  $lines = @()
  if ($stdout) { $lines += ($stdout -split "`r?`n") }
  if ($stderr) { $lines += ($stderr -split "`r?`n") }
  $nonEmpty = $lines | Where-Object { $_.Trim() }
  foreach ($l in $nonEmpty) { Write-Host $l }

  if ($code -ne 0) {
    $tail = ($nonEmpty | Select-Object -Last 3) -join ' | '
    $suffix = if ($tail) { ": $tail" } else { '' }
    throw "$Label failed (exit $code)$suffix"
  }
}

function Invoke-Uv([string[]]$UvArgs, [string]$Label, [int]$StagePct = 0, [string]$StageText = '') {
  $all = @($uvTlsArgs + $UvArgs)
  Invoke-ProcessWithHeartbeat $uv $all $Label $StagePct $StageText
}

function Invoke-PyHeartbeat([string[]]$PyArgs, [string]$Label, [int]$StagePct, [string]$StageText) {
  Invoke-ProcessWithHeartbeat $py $PyArgs $Label $StagePct $StageText
}

# 5. Create Python 3.11 venv if missing (reuse existing compatible Python when available)
$py = Join-Path $venv 'Scripts\python.exe'
$venvReady = $false
if (Test-Path -LiteralPath $py -PathType Leaf) {
  if (Test-CompatiblePython $py) {
    Emit-Stage 48 'Использую готовое окружение Python'
    $venvReady = $true
  } else {
    Write-Warning "Existing venv Python is incompatible or broken; recreating $venv"
    Remove-Item -LiteralPath $venv -Recurse -Force -ErrorAction SilentlyContinue
  }
}
if (-not $venvReady) {
  if ($PythonPath -and (Test-CompatiblePython $PythonPath)) {
    Emit-Stage 46 'Создаю окружение на базе найденного Python...'
    Invoke-Uv @('venv', '--no-python-downloads', '--python', $PythonPath, $venv) 'uv venv'
  } else {
    $sysPy = Find-CompatibleSystemPython
    if ($sysPy) {
      Emit-Stage 46 'Создаю окружение на базе системного Python...'
      Invoke-Uv @('venv', '--no-python-downloads', '--python', $sysPy, $venv) 'uv venv'
    } elseif ($NoPythonDownload -and -not $AllowPythonDownload) {
      throw 'COMPATIBLE_PYTHON_REQUIRED: Python 3.10-3.12 (x64) is required.'
    } else {
      Emit-Stage 44 'Устанавливаю изолированный Python 3.11 в папку Jarvis...'
      Invoke-Uv @('venv', '--managed-python', '--python', '3.11', $venv) 'uv venv'
    }
  }
}

# 6. Detect CUDA wheel channel and install torch/torchaudio only if not already importable
$hasTorch = $false
$installedTorchSpec = @()
try {
  $torchRes = Invoke-NativeCapture $py @('-c', "import torch, torchaudio; print(torch.__version__); print(torchaudio.__version__)")
  $out = @($torchRes.StdOut -split "`r?`n" | Where-Object { $_.Trim() })
  if ($torchRes.ExitCode -eq 0 -and $out.Count -ge 2) {
    $hasTorch = $true
    $installedTorchSpec = @("torch==$($out[0].Trim())", "torchaudio==$($out[1].Trim())")
    Write-Host "Keeping existing PyTorch: $($installedTorchSpec -join ', ')"
    Emit-Stage 72 'PyTorch уже установлен'
  }
} catch {}

if (-not $hasTorch) {
  $channel = $Cuda
  if ($channel -eq 'auto') {
    $channel = 'cpu'
    $nvsmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if ($nvsmi) {
      try {
        $ccRes = Invoke-NativeCapture $nvsmi.Source @('--query-gpu=compute_cap', '--format=csv,noheader')
        $ccRaw = ($ccRes.StdOut -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
        if ($ccRaw) {
          $cc = 0.0
          if ([double]::TryParse($ccRaw.Trim(), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$cc)) {
            if ($cc -ge 10.0) { $channel = 'cu128' } else { $channel = 'cu124' }
          }
        }
      } catch {}
    }
  }

  switch ($channel) {
    'cu128' { $torchVer = '2.7.1'; $torchPkgs = @('torch==2.7.1', 'torchaudio==2.7.1'); $indexUrl = 'https://download.pytorch.org/whl/cu128' }
    'cu124' { $torchVer = '2.6.0'; $torchPkgs = @('torch==2.6.0', 'torchaudio==2.6.0'); $indexUrl = 'https://download.pytorch.org/whl/cu124' }
    'cpu'   { $torchVer = '2.7.1'; $torchPkgs = @('torch==2.7.1', 'torchaudio==2.7.1'); $indexUrl = 'https://download.pytorch.org/whl/cpu' }
  }

  $pyTagRes = Invoke-NativeCapture $py @('-c', "import sys; print(f'cp{sys.version_info[0]}{sys.version_info[1]}')")
  $pyTagRaw = ($pyTagRes.StdOut -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
  $pyTag = if ($pyTagRaw) { ([string]$pyTagRaw).Trim() } else { 'cp311' }
  $wheelDir = Join-Path $dst '.wheels'
  $localTorchWhl = Join-Path $wheelDir "torch-$torchVer+$channel-$pyTag-$pyTag-win_amd64.whl"
  $localAudioWhl = Join-Path $wheelDir "torchaudio-$torchVer+$channel-$pyTag-$pyTag-win_amd64.whl"

  if ((Test-Path -LiteralPath $localTorchWhl -PathType Leaf) -and (Test-Path -LiteralPath $localAudioWhl -PathType Leaf)) {
    Emit-Stage 73 "Распаковка PyTorch ($channel)..."
    Invoke-Uv @('pip', 'install', '--python', $py, $localTorchWhl, $localAudioWhl) 'PyTorch install' 73 "Распаковка PyTorch ($channel)"
  } else {
    Emit-Stage 55 "Installing PyTorch ($channel)..."
    Invoke-Uv (@('pip', 'install', '--python', $py) + $torchPkgs + @('--index-url', $indexUrl)) 'PyTorch install' 55 "Загрузка PyTorch ($channel)"
  }
  $verifyTorch = Invoke-NativeCapture $py @('-c', "import torch, torchaudio; print(torch.__version__); print(torchaudio.__version__)")
  $out = @($verifyTorch.StdOut -split "`r?`n" | Where-Object { $_.Trim() })
  if ($verifyTorch.ExitCode -ne 0 -or $out.Count -lt 2) {
    $errTail = (($verifyTorch.StdErr -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 3) -join ' | ')
    throw "Failed to verify installed PyTorch$(if ($errTail) { ": $errTail" })"
  }
  $installedTorchSpec = @("torch==$($out[0].Trim())", "torchaudio==$($out[1].Trim())")
  if (Test-Path -LiteralPath $wheelDir) {
    Remove-Item -LiteralPath $wheelDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# 7. Install F5 runtime dependencies while keeping torch/torchaudio pinned (skip if already complete)
$depsReady = $false
try {
  $depsRes = Invoke-NativeCapture $py @('-c', "import f5_tts, ruaccent, num2words, soundfile, scipy, numpy, safetensors, vocos, einops, transformers, librosa, onnxruntime")
  if ($depsRes.ExitCode -eq 0) { $depsReady = $true }
} catch {}
if ($depsReady) {
  Write-Host "F5 runtime dependencies already installed."
  Emit-Stage 84 'Библиотеки F5-TTS уже установлены'
} else {
  Emit-Stage 75 'Installing F5-TTS and RUAccent...'
  $constraintFile = Join-Path ([IO.Path]::GetTempPath()) ("jarvis_torch_pin_" + [guid]::NewGuid().ToString('N') + ".txt")
  try {
    [IO.File]::WriteAllLines($constraintFile, $installedTorchSpec, [Text.UTF8Encoding]::new($false))
    $deps = @(
      'f5-tts==1.2.1',
      'ruaccent==2.0.0',
      'num2words==0.5.14',
      'soundfile==0.14.0',
      'scipy',
      'numpy==1.26.4',
      'safetensors',
      'vocos',
      'einops',
      'transformers==4.46.2',
      'librosa',
      'onnxruntime'
    )
    Invoke-Uv (@('pip', 'install', '--python', $py, '--no-upgrade', '-c', $constraintFile) + $deps) 'F5 dependency install' 78 'Установка F5-TTS и RUAccent'
  } finally {
    if (Test-Path -LiteralPath $constraintFile) { Remove-Item -LiteralPath $constraintFile -Force }
  }
}

# 8. Optional warmup to pre-download RUAccent and Vocos caches (skip online fetch if already cached)
if (-not $SkipWarmup) {
  $warmupCached = $false
  try {
    $env:HF_HUB_OFFLINE = '1'
    $warmupRes = Invoke-NativeCapture $py @('-c', "from ruaccent import RUAccent; a=RUAccent(); a.load(omograph_model_size='turbo3.1', use_dictionary=True, tiny_mode=False); from vocos import Vocos; Vocos.from_pretrained('charactr/vocos-mel-24khz')")
    if ($warmupRes.ExitCode -eq 0) { $warmupCached = $true }
  } catch {} finally {
    Remove-Item Env:HF_HUB_OFFLINE -ErrorAction SilentlyContinue
  }
  if ($warmupCached) {
    Write-Host "RUAccent and Vocos caches already present."
    Emit-Stage 94 'Кэш RUAccent и Vocos уже готов'
  } else {
    Emit-Stage 90 'Загрузка кэша RUAccent и Vocos...'
    Invoke-PyHeartbeat @('-c', "from ruaccent import RUAccent; a=RUAccent(); a.load(omograph_model_size='turbo3.1', use_dictionary=True, tiny_mode=False); from vocos import Vocos; Vocos.from_pretrained('charactr/vocos-mel-24khz'); print('Warmup complete')") 'Warmup' 90 'Загрузка кэша RUAccent и Vocos'
  }
}

# 9. Verify full runtime and write install marker atomically
Emit-Stage 97 'Verifying F5 runtime...'
$markerPath = Join-Path $dst '.f5-installed.json'
$markerTmp = "$markerPath.tmp"
$verifyRes = Invoke-NativeCapture $py @('-c', "import datetime, json, pathlib, platform, sys, torch, torchaudio, f5_tts, ruaccent, num2words, soundfile, vocos; data={'version':2,'cudaAvailable':bool(torch.cuda.is_available()),'torch':torch.__version__,'python':platform.python_version(),'installedAt':datetime.datetime.now(datetime.timezone.utc).isoformat()}; pathlib.Path(sys.argv[1]).write_text(json.dumps(data), encoding='utf-8'); print(json.dumps(data))", $markerTmp)
if ($verifyRes.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $markerTmp -PathType Leaf) -or (Get-Item -LiteralPath $markerTmp).Length -eq 0) {
  Remove-Item -LiteralPath $markerTmp -Force -ErrorAction SilentlyContinue
  $errTail = (($verifyRes.StdErr -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 3) -join ' | ')
  throw "F5 runtime verification failed$(if ($errTail) { ": $errTail" })"
}
Move-Item -LiteralPath $markerTmp -Destination $markerPath -Force

# Free ~3 GB of uv wheel cache after clean install
if (-not $Dev -and $env:UV_CACHE_DIR -and (Test-Path -LiteralPath $env:UV_CACHE_DIR)) {
  Remove-Item -LiteralPath $env:UV_CACHE_DIR -Recurse -Force -ErrorAction SilentlyContinue
}

Emit-Stage 100 'Ready'
Write-Host "Done! Restart Jarvis and select F5 (f5:jarvis) or Piper (ru_RU-jarvis-medium) in Settings > Voice."
