#!/usr/bin/env bash
set -euo pipefail

# Run in a disposable builder. Only the upstream checkout is mounted.
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=4 update
apt-get -o Acquire::Retries=4 install -y --no-install-recommends \
  build-essential cmake ninja-build curl ca-certificates git pkg-config libssl-dev
git config --global --add safe.directory /src
channel="$(awk -F'"' '/^channel *=/{print $2; exit}' rust-toolchain.toml)"
[[ "$channel" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
curl --retry 4 --proto '=https' -fsSL https://sh.rustup.rs |
  sh -s -- -y --default-toolchain "$channel" --profile minimal
export PATH="/root/.cargo/bin:/usr/local/cuda/bin:$PATH"
export CARGO_NET_RETRY=5
export ONECAT_SM70_LIB_DIR=/build/cpp
export CARGO_TARGET_DIR=/build/rust
export LD_LIBRARY_PATH="/build/cpp:${LD_LIBRARY_PATH:-}"

bash tools/v2/check_v2_hygiene.sh --check-source /src
cmake -S csrc/sm70 -B /build/cpp -G Ninja \
  -DCMAKE_CUDA_ARCHITECTURES=70 -DCMAKE_BUILD_TYPE=Release
cmake --build /build/cpp --target 1cat_sm70 test_abi_layout -j 3
ctest --test-dir /build/cpp -R '^test_abi_layout$' --no-tests=error --output-on-failure
bash tools/v2/check_v2_hygiene.sh --check-elf /build/cpp
cargo build --manifest-path crates/Cargo.toml --release --locked -j 3
bash tools/v2/check_v2_hygiene.sh --check-elf /build/rust/release
bin=/build/rust/release/onecat
lib=/build/cpp/lib1cat_sm70.so
"$bin" audit-ptx "$lib" --strict
"$bin" serve --help >/dev/null
bash tools/v2/package_release.sh --thin "$bin" "$lib" /out
cd /out
sha256sum -c ./*.sha256
