set -euo pipefail
here=$(realpath "$(dirname "$0")")
root=$(realpath "$here/../../..")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$root/Cargo.lock" "$work/Cargo.lock"
cat > "$work/Cargo.toml" <<TOML
[workspace]
[package]
name = "mw-asset-proxy-sites"
version = "0.1.0"
edition = "2021"
[[bin]]
name = "mw-asset-proxy-sites"
path = "$here/sites.rs"
[dependencies]
millwright-engine = { path = "$root/crates/millwright-engine" }
serde_json = "1"
tokio = { version = "1", features = ["full"] }
TOML
cargo build --offline --release --manifest-path "$work/Cargo.toml" --target-dir "$(dirname "$MW_BIN")"
test -x "$MW_BIN/mw-asset-proxy-sites"
