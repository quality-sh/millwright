#!/usr/bin/env bash
set -euo pipefail

# Packages a compiled Chromium out/millwright directory into a slim
# millwright-headless-shell tarball:
# 1. Strips unused locales (retaining only en-US.pak) to save ~50 MiB.
# 2. Verifies via ldd that desktop X11/ALSA/DBus/GLib/ATK deps are absent.
# 3. Produces a compressed tar.zst/tar.gz archive + SHA-256 manifest.

OUT_DIR="${1:?usage: package-headless-shell.sh <chromium-out-dir> <dest-dir> <arch>}"
DEST_DIR="${2:?usage: package-headless-shell.sh <chromium-out-dir> <dest-dir> <arch>}"
ARCH="${3:-linux-x64}"

STAGE="${DEST_DIR}/millwright-headless-shell-${ARCH}"
rm -rf "${STAGE}"
mkdir -p "${STAGE}/locales"

cp "${OUT_DIR}/headless_shell" "${STAGE}/millwright-headless-shell"
chmod 0755 "${STAGE}/millwright-headless-shell"

for f in icudtl.dat headless_lib_data.pak headless_lib_strings.pak v8_context_snapshot.bin snapshot_blob.bin libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1; do
  if [[ -f "${OUT_DIR}/${f}" ]]; then
    cp "${OUT_DIR}/${f}" "${STAGE}/${f}"
  fi
done

if [[ -f "${OUT_DIR}/locales/en-US.pak" ]]; then
  cp "${OUT_DIR}/locales/en-US.pak" "${STAGE}/locales/en-US.pak"
fi

# Verify pure Ozone headless dependency hygiene on Linux
if command -v ldd >/dev/null 2>&1; then
  FORBIDDEN='libX11|libXcomposite|libasound|libdbus-1|libglib-2|libatk-1'
  if ldd "${STAGE}/millwright-headless-shell" | grep -E "${FORBIDDEN}"; then
    echo "ERROR: Forbidden desktop shared library dependency detected!" >&2
    exit 1
  fi
fi

mkdir -p "${DEST_DIR}"
TARBALL="${DEST_DIR}/millwright-headless-shell-${ARCH}.tar.gz"
tar -C "${DEST_DIR}" -czf "${TARBALL}" "millwright-headless-shell-${ARCH}"
sha256sum "${TARBALL}" > "${TARBALL}.sha256"
ls -lh "${TARBALL}"
