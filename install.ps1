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
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($userPath -split ';') -notcontains $dir) {
  [Environment]::SetEnvironmentVariable('Path', "$dir;$userPath", 'User')
  $env:Path = "$dir;$env:Path"
  Write-Host "Added $dir to your PATH. Open a new terminal if 'argonaut' is not found."
}
Write-Host "Argonaut $(& $exe --version) installed. Run: argonaut"
