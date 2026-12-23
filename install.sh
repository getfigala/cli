#!/bin/sh
# The Figala CLI installer: curl -fsSL https://figala.dev/install.sh | sh
#
# Downloads the binary for this machine from the GitHub Release (getfigala/cli), checks it against SHA256SUMS, and puts it
# in ~/.figala/bin. It changes no shell startup file: if that folder is not on PATH, it prints the line to add.
#
#   FIGALA_VERSION=0.3.0       a given version (default: the latest)
#   FIGALA_INSTALL_DIR=<dir>   where to put it (default: ~/.figala/bin)
#
# Windows: npm install -g figala (or the .zip from the release page).
set -eu

RELEASES="${FIGALA_DOWNLOAD_URL:-https://github.com/getfigala/cli/releases}"
VERSION="${FIGALA_VERSION:-latest}"
DEST="${FIGALA_INSTALL_DIR:-$HOME/.figala/bin}"

fail() { printf 'figala install: %s\n' "$1" >&2; exit 1; }

os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail "unsupported system: $os (on Windows: npm install -g figala)" ;;
esac
case "$arch" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "unsupported CPU: $arch" ;;
esac
libc=""
if [ "$os" = linux ] && { ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; }; then libc="-musl"; fi
# An x64 shell under Rosetta on Apple silicon: the native arm64 binary.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi

name="figala-$os-$arch$libc.tar.gz"
if [ "$VERSION" = latest ]; then base="$RELEASES/latest/download"; else base="$RELEASES/download/v${VERSION#v}"; fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
download() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else fail "curl or wget is needed"; fi
}
download "$base/$name" "$tmp/$name" || fail "download failed: $base/$name"
download "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "download failed: $base/SHA256SUMS"

want=$(grep "  $name\$" "$tmp/SHA256SUMS" | cut -d ' ' -f 1)
[ -n "$want" ] || fail "$name is not listed in SHA256SUMS"
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/$name" | cut -d ' ' -f 1)
else got=$(shasum -a 256 "$tmp/$name" | cut -d ' ' -f 1); fi
[ "$want" = "$got" ] || fail "checksum mismatch for $name: the download is not the released file"

tar -xzf "$tmp/$name" -C "$tmp" figala
mkdir -p "$DEST"
mv "$tmp/figala" "$DEST/figala"
chmod 755 "$DEST/figala"
if ! installed=$(FIGALA_OUTPUT=text "$DEST/figala" --version 2>/dev/null); then
  [ -n "$libc" ] && fail "the binary does not start: on Alpine and other musl systems it needs libstdc++ and libgcc (apk add libstdc++ libgcc)"
  fail "the binary does not run on this machine ($os-$arch$libc)"
fi

printf 'figala %s installed: %s\n' "$installed" "$DEST/figala"
# shellcheck disable=SC2016 # the line to copy keeps $PATH literally
case ":$PATH:" in
  *":$DEST:"*) ;;
  *) printf 'Add it to your PATH, for example in your shell startup file:\n  export PATH="%s:$PATH"\n' "$DEST" ;;
esac
