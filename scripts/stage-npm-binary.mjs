#!/usr/bin/env node
// Stages the compiled Rust `bloodwright-sched` release binary into its platform-specific
// npm optionalDependency package directory (`dist/npm/@bloodwright/sched-<os>-<arch>`),
// matching the esbuild / Biome / Provenance prebuilt distribution pattern.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const mainPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/bloodwright/package.json'), 'utf8'));

const TARGETS = {
  'linux-x64': { pkg: '@bloodwright/sched-linux-x64', os: ['linux'], cpu: ['x64'], libc: ['glibc'], bin: 'bloodwright-sched' },
  'linux-x64-musl': { pkg: '@bloodwright/sched-linux-x64-musl', os: ['linux'], cpu: ['x64'], libc: ['musl'], bin: 'bloodwright-sched' },
  'linux-arm64': { pkg: '@bloodwright/sched-linux-arm64', os: ['linux'], cpu: ['arm64'], libc: ['glibc'], bin: 'bloodwright-sched' },
  'linux-arm64-musl': { pkg: '@bloodwright/sched-linux-arm64-musl', os: ['linux'], cpu: ['arm64'], libc: ['musl'], bin: 'bloodwright-sched' },
  'darwin-arm64': { pkg: '@bloodwright/sched-darwin-arm64', os: ['darwin'], cpu: ['arm64'], bin: 'bloodwright-sched' },
  'darwin-x64': { pkg: '@bloodwright/sched-darwin-x64', os: ['darwin'], cpu: ['x64'], bin: 'bloodwright-sched' },
  'win32-x64': { pkg: '@bloodwright/sched-win32-x64', os: ['win32'], cpu: ['x64'], bin: 'bloodwright-sched.exe' },
};

const targetKey = process.argv[2] || `${process.platform}-${process.arch}`;
const target = TARGETS[targetKey];
if (!target) {
  console.error(`Unknown target "${targetKey}". Valid targets: ${Object.keys(TARGETS).join(', ')}`);
  process.exit(1);
}

const explicitBin = process.argv[3];
const binCandidates = [
  explicitBin,
  path.join(repoRoot, 'target/release', target.bin),
  process.env.CARGO_TARGET_DIR ? path.join(process.env.CARGO_TARGET_DIR, 'release', target.bin) : null,
  path.join(os.homedir(), '.cache/cargo-target/release', target.bin),
].filter(Boolean);

const srcBin = binCandidates.find(p => fs.existsSync(p));
if (!srcBin) {
  console.error(`Compiled binary "${target.bin}" not found. Build it first with: cargo build --release --bin bloodwright-sched`);
  process.exit(1);
}

const outDir = path.join(repoRoot, 'dist/npm', target.pkg);
const binDir = path.join(outDir, 'bin');
fs.mkdirSync(binDir, { recursive: true });

const destBin = path.join(binDir, target.bin);
fs.copyFileSync(srcBin, destBin);
if (!target.bin.endsWith('.exe'))
  fs.chmodSync(destBin, 0o755);

const pkgManifest = {
  name: target.pkg,
  version: mainPkg.version,
  description: `Prebuilt Rust bloodwright-sched binary for ${targetKey}`,
  license: mainPkg.license,
  os: target.os,
  cpu: target.cpu,
  ...(target.libc ? { libc: target.libc } : {}),
  files: ['bin/'],
  repository: mainPkg.repository,
};

fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(pkgManifest, null, 2) + '\n');
console.log(`Staged ${target.pkg}@${mainPkg.version} -> ${destBin} (${fs.statSync(destBin).size} bytes)`);
