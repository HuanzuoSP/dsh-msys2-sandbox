#!/usr/bin/env bash
set -euo pipefail

export MSYSTEM=UCRT64
export CHERE_INVOKING=1
export MSYS2_PATH_TYPE=inherit
export PATH="/usr/bin:/opt/bin:/ucrt64/bin:$PATH"

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
runtime_root="$repo_root/scripts/msys2-runtime"
export XMAKE_GLOBALDIR="$runtime_root/build/xmake-global"
export MSYS2_ROOT_WIN="$(cygpath -aw /)"
export MSYS2_BASH="$(cygpath -aw /usr/bin/bash.exe)"
export http_proxy="${http_proxy:-http://127.0.0.1:7890}"
export https_proxy="${https_proxy:-http://127.0.0.1:7890}"
export all_proxy="${all_proxy:-http://127.0.0.1:7890}"
export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy" ALL_PROXY="$all_proxy"
export no_proxy="${no_proxy:-localhost,127.*,192.168.*,10.*,172.16.*,172.17.*,172.18.*,172.19.*,172.20.*,172.21.*,172.22.*,172.23.*,172.24.*,172.25.*,172.26.*,172.27.*,172.28.*,172.29.*,172.30.*,172.31.*,<local>}"
export NO_PROXY="$no_proxy"

cd "$repo_root"
exec xmake msys2-runtime "$@"
