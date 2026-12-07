#!/bin/sh
# Argonaut installer: curl -fsSL https://argoai.top/argonaut/install.sh | sh
# Downloads the latest release for this machine into ~/.argonaut/bin and puts it on PATH.
set -eu

REPO="Celaris-dev1/Argonaut"
DIR="${ARGONAUT_INSTALL_DIR:-$HOME/.argonaut/bin}"

os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
case "$os" in
  linux) os=linux ;;
  darwin) os=darwin ;;
  *) echo "argonaut: $os is not supported by this installer. On Windows, run this in PowerShell instead: irm https://argoai.top/argonaut/install.ps1 | iex" >&2; exit 1 ;;
esac
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "argonaut: unsupported CPU $arch" >&2; exit 1 ;;
esac

url="https://github.com/$REPO/releases/latest/download/argonaut-$os-$arch"
mkdir -p "$DIR"
echo "Downloading Argonaut for $os-$arch…"
if command -v curl >/dev/null 2>&1; then
  curl -fL --progress-bar "$url" -o "$DIR/argonaut.tmp"
else
  wget -q --show-progress "$url" -O "$DIR/argonaut.tmp"
fi
chmod +x "$DIR/argonaut.tmp"
mv "$DIR/argonaut.tmp" "$DIR/argonaut"
# macOS quarantines downloaded binaries; clear it so the first run is not blocked.
[ "$os" = darwin ] && xattr -d com.apple.quarantine "$DIR/argonaut" 2>/dev/null || true

case ":$PATH:" in
  *":$DIR:"*) ;;
  *)
    line="export PATH=\"$DIR:\$PATH\""
    for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
      [ -f "$rc" ] && ! grep -qs "$DIR" "$rc" && printf '\n%s\n' "$line" >> "$rc"
    done
    echo "Added $DIR to your PATH. Open a new terminal, or run: $line"
    ;;
esac

echo "Argonaut $("$DIR/argonaut" --version) installed. Run: argonaut"
