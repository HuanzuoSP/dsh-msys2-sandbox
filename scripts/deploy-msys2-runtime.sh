#!/usr/bin/env bash
# Deploy the freshly built patched MSYS2 runtime into an isolated MSYS2 root.
#
#   bash scripts/deploy-msys2-runtime.sh --root <path> [--build-root <path>] [--package <file>] [--dry-run] [--force]
#   (or set DSH_MSYS2_RUNTIME_ROOT / DSH_MSYS2_RUNTIME_BUILD_ROOT)
#
# Pick up the newest msys2-runtime-*.pkg.tar.zst produced by
# `bash scripts/xmake-msys2-runtime.sh`, extract only usr/bin/msys-2.0.dll and
# usr/bin/strace.exe, back up the current files in place, install the new ones,
# and verify the copy by SHA-256.
#
# Must run from a normal (unconfined) UCRT64 shell: it writes outside the
# workspace and it needs tar with zstd support.
set -euo pipefail

usage() {
  sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
runtime_root="$repo_root/scripts/msys2-runtime"
maintained_patch="$runtime_root/0001-dsh-private-object-namespace.patch"
patch_name="0048-DSH-use-private-object-namespace-for-MSYS2-runtime.patch"

root="${DSH_MSYS2_RUNTIME_ROOT:-}"
build_root_override="${DSH_MSYS2_RUNTIME_BUILD_ROOT:-}"
package_override=""
dry_run=0
force=0

while (($#)); do
  case "$1" in
    --root)
      [[ $# -ge 2 ]] || { echo "--root needs a value" >&2; exit 64; }
      root="$2"
      shift 2
      ;;
    --root=*)
      root="${1#*=}"
      shift
      ;;
    --build-root)
      [[ $# -ge 2 ]] || { echo "--build-root needs a value" >&2; exit 64; }
      build_root_override="$2"
      shift 2
      ;;
    --build-root=*)
      build_root_override="${1#*=}"
      shift
      ;;
    --package)
      [[ $# -ge 2 ]] || { echo "--package needs a value" >&2; exit 64; }
      package_override="$2"
      shift 2
      ;;
    --package=*)
      package_override="${1#*=}"
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    --force)
      force=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      usage >&2
      exit 64
      ;;
  esac
done

build_root="${build_root_override:-$runtime_root/build}"
if command -v cygpath >/dev/null 2>&1; then
  build_root="$(cygpath -u "$build_root")"
fi
package_dir="$build_root/runtime-package/msys2-runtime"

say() { printf '%s\n' "$*"; }
fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

if [[ ${MSYSTEM:-} != UCRT64 ]]; then
  fail "run this script from the daily MSYS2 UCRT64 Bash (MSYSTEM=UCRT64)"
fi

[[ -f "$maintained_patch" ]] || fail "maintained patch not found: $maintained_patch"
[[ -d "$package_dir" ]] || fail "build tree not found: $package_dir (run the build first)"
if [[ -z "$root" ]]; then
  fail "no isolated MSYS2 root given; pass --root <path> or set DSH_MSYS2_RUNTIME_ROOT"
fi
[[ -d "$root/usr/bin" ]] || fail "isolated root has no usr/bin: $root"

# Never install into the MSYS2 root the script itself is running from.
current_root=""
if command -v cygpath >/dev/null 2>&1; then
  current_root="$(cygpath -u / 2>/dev/null || true)"
fi
if [[ -n "$current_root" ]]; then
  target_norm="$(cygpath -u "$root" 2>/dev/null || printf '%s' "$root")"
  target_norm="$(cd "$target_norm" 2>/dev/null && pwd || printf '%s' "$target_norm")"
  current_norm="$(cd "$current_root" 2>/dev/null && pwd || printf '%s' "$current_root")"
  if [[ "$target_norm" == "$current_norm" ]]; then
    fail "refusing to install into the running MSYS2 root ($root); point --root at the isolated root"
  fi
fi

want_hash="$(sha256sum "$maintained_patch" | cut -d' ' -f1)"
say "maintained patch sha256: $want_hash"

built_patch="$package_dir/$patch_name"
if [[ -f "$built_patch" ]]; then
  got_hash="$(sha256sum "$built_patch" | cut -d' ' -f1)"
  if [[ "$got_hash" != "$want_hash" ]]; then
    say "build tree patch sha256:  $got_hash (STALE)"
    if ((force)); then
      say "WARNING: continuing anyway because --force was given; the package may not contain the current runtime patch."
    else
      fail "the build tree carries a different patch. Run scripts/xmake-msys2-runtime.sh (it re-syncs the recipe and the PKGBUILD checksum), rebuild, then deploy again. Use --force only for a deliberate stale-binary deployment."
    fi
  else
    say "build tree patch sha256:  $got_hash (matches maintained patch)"
  fi
else
  say "build tree patch: missing ($built_patch)"
  ((force)) || fail "no $patch_name in the build tree; rebuild through scripts/xmake-msys2-runtime.sh or pass --force"
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Pipes in this script run under `set -o pipefail`; list to a file first so an
# early-exiting grep cannot turn a good archive into a SIGPIPE failure.
package_has_runtime_dll() {
  local archive="$1" listing="$work/listing.txt"
  tar -tf "$archive" >"$listing" 2>/dev/null || return 1
  grep -qE '(^|/)usr/bin/msys-2\.0\.dll$' "$listing"
}

if [[ -n "$package_override" ]]; then
  [[ -f "$package_override" ]] || fail "package not found: $package_override"
  package_has_runtime_dll "$package_override" \
    || fail "package does not contain usr/bin/msys-2.0.dll: $package_override"
  pkg="$package_override"
else
  shopt -s nullglob
  packages=("$package_dir"/msys2-runtime-*.pkg.tar.zst)
  shopt -u nullglob
  ((${#packages[@]})) || fail "no msys2-runtime-*.pkg.tar.zst in $package_dir; run the build first"

  # makepkg also emits -debug/-devel splits; only the runtime package has the DLL.
  pkg=""
  for candidate in "${packages[@]}"; do
    if ! package_has_runtime_dll "$candidate"; then
      say "skip (no usr/bin/msys-2.0.dll): $(basename "$candidate")"
      continue
    fi
    [[ -z "$pkg" || "$candidate" -nt "$pkg" ]] && pkg="$candidate"
  done
  [[ -n "$pkg" ]] || fail "no package in $package_dir contains usr/bin/msys-2.0.dll; rebuild the runtime package"
fi
say "package: ${pkg#"$repo_root"/}"

newer_than_patch=1
if [[ -f "$built_patch" && "$pkg" -ot "$built_patch" ]]; then
  newer_than_patch=0
  if ((force)); then
    say "WARNING: package is older than the build-tree patch; --force given, continuing."
  else
    fail "the newest package predates the build-tree patch; rebuild before deploying (or pass --force)."
  fi
fi

say "extracting usr/bin/msys-2.0.dll and usr/bin/strace.exe"
tar -xf "$pkg" -C "$work" usr/bin/msys-2.0.dll usr/bin/strace.exe
[[ -f "$work/usr/bin/msys-2.0.dll" ]] || fail "package does not contain usr/bin/msys-2.0.dll"

install_one() {
  local src="$1" dst="$2" label
  label="$(basename "$dst")"
  if [[ -f "$dst" ]]; then
    local backup="$dst.bak-$(date +%Y%m%d-%H%M%S)"
    say "backup:  $label -> $(basename "$backup")"
    ((dry_run)) || cp -p -- "$dst" "$backup"
  fi
  say "install: $label"
  ((dry_run)) || cp -p -- "$src" "$dst"
  if ((!dry_run)); then
    local a b
    a="$(sha256sum "$src" | cut -d' ' -f1)"
    b="$(sha256sum "$dst" | cut -d' ' -f1)"
    [[ "$a" == "$b" ]] || fail "post-install SHA-256 mismatch for $label ($a != $b)"
    say "verified $label sha256: $a"
  fi
}

install_one "$work/usr/bin/msys-2.0.dll" "$root/usr/bin/msys-2.0.dll"
if [[ -f "$work/usr/bin/strace.exe" ]]; then
  install_one "$work/usr/bin/strace.exe" "$root/usr/bin/strace.exe"
fi

say ""
if ((dry_run)); then
  say "dry run complete; nothing was written."
else
  say "deployed to $root."
  say "Next: confirm the new DLL has no getenv call inside dsh_private_namespace_root,"
  say "then re-run the fork probe in the target dsh-bash-ucrt64 workspace-write session."
fi
