#!/bin/bash
set -euo pipefail
echo '+cpu +memory' | sudo tee /sys/fs/cgroup/cgroup.subtree_control
for name in "$@"; do
  dir="/sys/fs/cgroup/highw-$name"
  sudo mkdir "$dir"
  echo 8589934592 | sudo tee "$dir/memory.max"
  echo 0 | sudo tee "$dir/memory.swap.max"
  echo '200000 100000' | sudo tee "$dir/cpu.max"
done
