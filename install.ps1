# Argonaut installer for Windows: irm https://argoai.top/argonaut/install.ps1 | iex
# Downloads the latest release into %USERPROFILE%\.argonaut\bin and adds it to your PATH.
$ErrorActionPreference = 'Stop'
$repo = 'Celaris-dev1/Argonaut'
$dir = if ($env:ARGONAUT_INSTALL_DIR) { $env:ARGONAUT_INSTALL_DIR } else { Join-Path $HOME '.argonaut\bin' }
if (-not [Environment]::Is64BitOperatingSystem) { Write-Error 'Argonaut needs 64-bit Windows.'; exit 1 }
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$exe = Join-Path $dir 'argonaut.exe'
Write-Host 'Downloading Argonaut for Windows...'
$ProgressPreference = 'SilentlyContinue'
Invoke-WebRequest -UseBasicParsing "https://github.com/$repo/releases/latest/download/argonaut-windows-x64.exe" -OutFile "$exe.tmp"
Move-Item -Force "$exe.tmp" $exe
# Bundled ripgrep for the grep tool, dropped next to the argonaut binary.
try {
  $rgVersion = '14.1.1'
  $rgZip = Join-Path $dir 'rg.zip'
  Write-Host 'Downloading ripgrep for the grep tool...'
  Invoke-WebRequest -UseBasicParsing "https://github.com/BurntSushi/ripgrep/releases/download/$rgVersion/ripgrep-$rgVersion-x86_64-pc-windows-msvc.zip" -OutFile $rgZip
  Expand-Archive -Force $rgZip (Join-Path $dir 'rg-extract')
  Move-Item -Force (Join-Path $dir "rg-extract\ripgrep-$rgVersion-x86_64-pc-windows-msvc\rg.exe") (Join-Path $dir 'rg.exe')
  Remove-Item -Recurse -Force $rgZip, (Join-Path $dir 'rg-extract')
} catch {
  Write-Host 'argonaut: ripgrep download failed; the grep tool needs rg on PATH.'
}
# Bundled security skills into the user skills directory Argonaut discovers.
try {
  $configBase = if ($env:ARGONAUT_CONFIG_DIR) { $env:ARGONAUT_CONFIG_DIR } elseif ($env:XDG_CONFIG_HOME) { Join-Path $env:XDG_CONFIG_HOME 'argonaut' } else { Join-Path $HOME '.config\argonaut' }
  $skillsDir = Join-Path $configBase 'skills'
  New-Item -ItemType Directory -Force -Path $skillsDir | Out-Null
  $skillsZip = Join-Path $dir 'skills.zip'
  Write-Host 'Downloading bundled security skills...'
  Invoke-WebRequest -UseBasicParsing "https://codeload.github.com/$repo/zip/refs/heads/main" -OutFile $skillsZip
  Expand-Archive -Force $skillsZip (Join-Path $dir 'skills-extract')
  Copy-Item -Recurse -Force (Join-Path $dir 'skills-extract\Argonaut-main\skills\*') $skillsDir
  Remove-Item -Recurse -Force $skillsZip, (Join-Path $dir 'skills-extract')
  Write-Host "Security skills installed to $skillsDir"
} catch {
  Write-Host 'argonaut: skills download failed; Argonaut still works without them.'
}
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($userPath -split ';') -notcontains $dir) {
  [Environment]::SetEnvironmentVariable('Path', "$dir;$userPath", 'User')
  $env:Path = "$dir;$env:Path"
  Write-Host "Added $dir to your PATH. Open a new terminal if 'argonaut' is not found."
}
Write-Host "Argonaut $(& $exe --version) installed. Run: argonaut (free no login: Qwen 10M/day, Astra 5M/day, Symbiosis v2/Palamedes/Cerberus 10M/day — login = Scout 20M/10M/20M)"
