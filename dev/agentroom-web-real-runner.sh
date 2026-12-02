#!/usr/bin/env bash
set -euo pipefail

# Run in a disposable Linux checkout with Chromium's OS libraries installed.
# Pass --ci to prepare the checkout and install Chromium for the hosted job.
platform=${1:-}
prepare=${2:-}
source_archive=${3:-}
if [[ "$platform" != linux && "$platform" != wsl2 ]] || [[ -n "$prepare" && "$prepare" != --ci ]]; then
  echo 'Usage: bash dev/agentroom-web-real-runner.sh linux|wsl2 [--ci]' >&2
  exit 2
fi
if [[ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]]; then
  echo 'The acceptance harness uses the upstream x86_64 Linux model server.' >&2
  exit 2
fi

umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/agentroom-real-runner.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
export TMPDIR="$work/tmp"
export npm_config_cache="$work/npm-cache"
export PLAYWRIGHT_BROWSERS_PATH="$work/chromium"
mkdir -p "$TMPDIR" "$work/tools" "$work/llama"

if [[ -n "$source_archive" ]]; then
  mkdir "$work/checkout"
  tar -xf "$source_archive" -C "$work/checkout"
  cd "$work/checkout"
fi

download() {
  curl --fail --silent --show-error --location --retry 2 --max-time 240 "$1" -o "$2"
  echo "$3  $2" | sha256sum --check --status
}

node_archive=node-v22.23.5-linux-x64
download "https://nodejs.org/dist/v22.23.5/$node_archive.tar.xz" "$work/node.tar.xz" \
  cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
tar -xJf "$work/node.tar.xz" -C "$work"
export PATH="$work/$node_archive/bin:$work/tools/node_modules/.bin:$PATH"
npm install --prefix "$work/tools" --no-audit --no-fund --loglevel error \
  @earendil-works/pi-coding-agent@0.85.1 pnpm@11.7.0

if [[ "$prepare" == --ci ]]; then
  ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install --frozen-lockfile
  pnpm build:personal
fi
install_args=(chromium)
if [[ "$platform" == wsl2 && "$prepare" == --ci ]]; then
  install_args=(--with-deps chromium)
fi
pnpm --filter @agentstudio/desktop exec playwright install "${install_args[@]}"
if [[ "$platform" == wsl2 && "$prepare" == --ci ]]; then
  apt-get install --yes --no-install-recommends libgomp1
fi

download https://github.com/ggml-org/llama.cpp/releases/download/b12751/llama-b12751-bin-ubuntu-x64.tar.gz "$work/llama.tar.gz" \
  d0f565208f8b28b1129e95d723a05e58a6ec97c87f7ca933df8023fa60a274ea
tar -xzf "$work/llama.tar.gz" -C "$work/llama" --strip-components=1
LD_LIBRARY_PATH="$work/llama" "$work/llama/llama-server" --version
download https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf "$work/qwen.gguf" \
  74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db

node dev/agentroom-web-real-runner.mjs "$platform" "$work" "$work/llama/llama-server" "$work/qwen.gguf"
