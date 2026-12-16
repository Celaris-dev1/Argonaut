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

# Bundled ripgrep for the grep tool, dropped next to the argonaut binary.
RG_VERSION="14.1.1"
case "$os-$arch" in
  linux-x64) rg_target="x86_64-unknown-linux-musl" ;;
  linux-arm64) rg_target="aarch64-unknown-linux-gnu" ;;
  darwin-x64) rg_target="x86_64-apple-darwin" ;;
  darwin-arm64) rg_target="aarch64-apple-darwin" ;;
  *) rg_target="" ;;
esac
if [ -n "$rg_target" ]; then
  rg_url="https://github.com/BurntSushi/ripgrep/releases/download/$RG_VERSION/ripgrep-$RG_VERSION-$rg_target.tar.gz"
  echo "Downloading ripgrep for the grep tool…"
  if command -v curl >/dev/null 2>&1; then
    curl -fsL "$rg_url" -o "$DIR/rg.tar.gz" || true
  else
    wget -q "$rg_url" -O "$DIR/rg.tar.gz" || true
  fi
  if [ -f "$DIR/rg.tar.gz" ] && tar --no-same-owner -xzf "$DIR/rg.tar.gz" -C "$DIR" --strip-components=1 "ripgrep-$RG_VERSION-$rg_target/rg" 2>/dev/null; then
    chmod +x "$DIR/rg"
    [ "$os" = darwin ] && xattr -d com.apple.quarantine "$DIR/rg" 2>/dev/null || true
  else
    echo "argonaut: ripgrep download failed; the grep tool needs rg on PATH." >&2
  fi
  rm -f "$DIR/rg.tar.gz"
fi
# Bundled security skills (hack-skills + defensive checks) into the user
# skills directory Argonaut discovers: <config>/argonaut/skills.
SKILLS_DIR="${ARGONAUT_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/argonaut}/skills"
echo "Downloading bundled security skills…"
mkdir -p "$SKILLS_DIR"
if command -v curl >/dev/null 2>&1; then
  curl -fsL "https://codeload.github.com/$REPO/tar.gz/refs/heads/main" -o "$DIR/skills.tar.gz" || true
else
  wget -q "https://codeload.github.com/$REPO/tar.gz/refs/heads/main" -O "$DIR/skills.tar.gz" || true
fi
if [ -f "$DIR/skills.tar.gz" ] && tar --no-same-owner -xzf "$DIR/skills.tar.gz" -C "$SKILLS_DIR" --strip-components=2 "Argonaut-main/skills" 2>/dev/null; then
  echo "Security skills installed to $SKILLS_DIR"
else
  echo "argonaut: skills download failed; Argonaut still works without them." >&2
fi
rm -f "$DIR/skills.tar.gz"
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

echo "Argonaut $("$DIR/argonaut" --version) installed. Run: argonaut (free no login: Qwen 10M/day, Astra 5M/day, Symbiosis v2/Palamedes/Cerberus 10M/day — login = Scout 20M/10M/20M)"
