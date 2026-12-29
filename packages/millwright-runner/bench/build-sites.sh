set -euo pipefail
here=$(realpath "$(dirname "$0")")
deps=$MW_BIN/deps
args=()
for name in millwright_engine serde_json tokio; do
  libs=("$deps/lib$name-"*.rlib)
  test "${#libs[@]}" = 1
  args+=(--extern "$name=${libs[0]}")
done
rustc --edition 2021 "$here/sites.rs" -L "dependency=$deps" "${args[@]}" -o "$MW_BIN/mw-asset-proxy-sites"
