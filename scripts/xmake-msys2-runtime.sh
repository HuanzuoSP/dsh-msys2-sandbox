#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bash scripts/xmake-msys2-runtime.sh [wrapper-options] [--] [xmake-options]

Build the patched MSYS2 runtime. Wrapper options override environment variables:
  --build-root <path>      Build directory (env: DSH_MSYS2_RUNTIME_BUILD_ROOT)
  --variant <clean|dev>    Patch variant; dev keeps dsh_diag logging
                           (env: DSH_RUNTIME_PATCH_VARIANT)
  --runtime-root <path>    Isolated deploy root for --install
                           (env: DSH_MSYS2_RUNTIME_ROOT)
  --proxy <url>            Set http_proxy, https_proxy and all_proxy
  --http-proxy <url>       Override http_proxy / HTTP_PROXY only
  --https-proxy <url>      Override https_proxy / HTTPS_PROXY only
  --all-proxy <url>        Override all_proxy / ALL_PROXY only
  --no-proxy <list>        Set no_proxy / NO_PROXY bypass list
  -h, --help               Show this help

Remaining arguments are passed to `xmake msys2-runtime`
(for example --check, --install, -c, -i).
EOF
}

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
runtime_root="$repo_root/scripts/msys2-runtime"
build_root_override="${DSH_MSYS2_RUNTIME_BUILD_ROOT:-}"
variant="${DSH_RUNTIME_PATCH_VARIANT:-clean}"
runtime_root_target="${DSH_MSYS2_RUNTIME_ROOT:-}"
proxy_all=""
http_proxy_arg=""
https_proxy_arg=""
all_proxy_arg=""
no_proxy_arg=""
xmake_args=()

while (($#)); do
  case "$1" in
    --build-root)
      [[ $# -ge 2 ]] || { echo "--build-root needs a value" >&2; exit 64; }
      build_root_override="$2"
      shift 2
      ;;
    --build-root=*)
      build_root_override="${1#*=}"
      shift
      ;;
    --variant | --patch-variant)
      [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; exit 64; }
      variant="$2"
      shift 2
      ;;
    --variant=* | --patch-variant=*)
      variant="${1#*=}"
      shift
      ;;
    --runtime-root | --install-root)
      [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; exit 64; }
      runtime_root_target="$2"
      shift 2
      ;;
    --runtime-root=* | --install-root=*)
      runtime_root_target="${1#*=}"
      shift
      ;;
    --proxy)
      [[ $# -ge 2 ]] || { echo "--proxy needs a value" >&2; exit 64; }
      proxy_all="$2"
      shift 2
      ;;
    --proxy=*)
      proxy_all="${1#*=}"
      shift
      ;;
    --http-proxy)
      [[ $# -ge 2 ]] || { echo "--http-proxy needs a value" >&2; exit 64; }
      http_proxy_arg="$2"
      shift 2
      ;;
    --http-proxy=*)
      http_proxy_arg="${1#*=}"
      shift
      ;;
    --https-proxy)
      [[ $# -ge 2 ]] || { echo "--https-proxy needs a value" >&2; exit 64; }
      https_proxy_arg="$2"
      shift 2
      ;;
    --https-proxy=*)
      https_proxy_arg="${1#*=}"
      shift
      ;;
    --all-proxy)
      [[ $# -ge 2 ]] || { echo "--all-proxy needs a value" >&2; exit 64; }
      all_proxy_arg="$2"
      shift 2
      ;;
    --all-proxy=*)
      all_proxy_arg="${1#*=}"
      shift
      ;;
    --no-proxy)
      [[ $# -ge 2 ]] || { echo "--no-proxy needs a value" >&2; exit 64; }
      no_proxy_arg="$2"
      shift 2
      ;;
    --no-proxy=*)
      no_proxy_arg="${1#*=}"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      xmake_args+=("$@")
      break
      ;;
    *)
      xmake_args+=("$1")
      shift
      ;;
  esac
done

if [[ ${MSYSTEM:-} != UCRT64 ]]; then
  printf 'ERROR: run this script from the MSYS2 UCRT64 Bash (MSYSTEM=UCRT64)\n' >&2
  exit 1
fi
if ! command -v cygpath >/dev/null 2>&1; then
  printf 'ERROR: cygpath is unavailable; run from the MSYS2 UCRT64 Bash\n' >&2
  exit 1
fi
if ! command -v xmake >/dev/null 2>&1; then
  printf 'ERROR: xmake is unavailable on PATH; install xmake in the UCRT64 toolchain\n' >&2
  exit 1
fi
case "$variant" in
  clean | dev) ;;
  *)
    printf 'ERROR: patch variant must be clean or dev (--variant / DSH_RUNTIME_PATCH_VARIANT; got %s)\n' "$variant" >&2
    exit 64
    ;;
esac

export MSYSTEM=UCRT64
export CHERE_INVOKING=1
export MSYS2_PATH_TYPE=inherit
export PATH="/usr/bin:/opt/bin:/ucrt64/bin:$PATH"
# MSYS2 converts path-list variables to Windows form for native xmake; the
# UCRT64 automake wrapper then misparses that value. Let aclocal use its
# built-in /usr/share/aclocal default inside the build shell.
unset ACLOCAL_PATH

if [[ -n "$build_root_override" ]]; then
  if [[ "$build_root_override" == /* ]]; then
    build_root_override="$(cygpath -w "$build_root_override")"
  fi
  export DSH_MSYS2_RUNTIME_BUILD_ROOT="$build_root_override"
fi
export DSH_RUNTIME_PATCH_VARIANT="$variant"
if [[ -n "$runtime_root_target" ]]; then
  export DSH_MSYS2_RUNTIME_ROOT="$runtime_root_target"
fi
if [[ -n "$proxy_all" ]]; then
  [[ -n "$http_proxy_arg" ]] || http_proxy_arg="$proxy_all"
  [[ -n "$https_proxy_arg" ]] || https_proxy_arg="$proxy_all"
  [[ -n "$all_proxy_arg" ]] || all_proxy_arg="$proxy_all"
fi
if [[ -n "$http_proxy_arg" ]]; then
  export http_proxy="$http_proxy_arg" HTTP_PROXY="$http_proxy_arg"
fi
if [[ -n "$https_proxy_arg" ]]; then
  export https_proxy="$https_proxy_arg" HTTPS_PROXY="$https_proxy_arg"
fi
if [[ -n "$all_proxy_arg" ]]; then
  export all_proxy="$all_proxy_arg" ALL_PROXY="$all_proxy_arg"
fi
if [[ -n "$no_proxy_arg" ]]; then
  export no_proxy="$no_proxy_arg" NO_PROXY="$no_proxy_arg"
fi
build_root="${build_root_override:-$runtime_root/build}"
export XMAKE_GLOBALDIR="$build_root/xmake-global"
export MSYS2_ROOT_WIN="$(cygpath -aw /)"
export MSYS2_BASH="$(cygpath -aw /usr/bin/bash.exe)"

cd "$repo_root"
exec xmake msys2-runtime "${xmake_args[@]}"
