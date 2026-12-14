#!/usr/bin/env bash

# Smoke test for the UCRT64 shell currently hosting this script.
# Usage: source .../smoke-test-ucrt64.sh [root] [mode] [workspace] [write-mode]
#   root       expected MSYS2 root, e.g. /d/codex/msys2-dsh-fresh
#   mode       restricted | full-access | auto
#   workspace  directory whose write boundary is checked (default: $PWD)
#   write-mode workspace-write | read-only | full-access | any (default: any)

expected_root=${1:-}
expected_mode=${2:-auto}
workspace=${3:-$PWD}
expected_write=${4:-any}
failures=0
skips=0

pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }
skip() { printf 'SKIP  %s\n' "$1"; skips=$((skips + 1)); }

printf 'UCRT64 Bash smoke test\n'
printf '  bash: %s\n' "${BASH:-unknown}"
printf '  MSYSTEM: %s\n' "${MSYSTEM:-unset}"
printf '  MSYSTEM_PREFIX: %s\n' "${MSYSTEM_PREFIX:-unset}"
printf '  namespace marker: %s\n' "${DSH_MSYS2_PRIVATE_NAMESPACE:-unset}"
if [[ -n ${DSH_MSYS_NAMESPACE_HANDLE:-} ]]; then
  printf '  namespace handle: present\n'
else
  printf '  namespace handle: missing\n'
fi
if [[ -n ${DSH_MSYS_NAMESPACE_SID:-} ]]; then
  printf '  namespace capability SID: present\n'
else
  printf '  namespace capability SID: missing\n'
fi

if [[ ${MSYSTEM:-} == UCRT64 && -d /ucrt64/bin ]]; then
  pass 'UCRT64 environment selected'
else
  fail 'expected MSYSTEM=UCRT64 and an active /ucrt64/bin directory'
fi

active_root=${MSYSTEM_PREFIX:-}
active_root=${active_root//\\//}
active_root=${active_root%/ucrt64}
active_root=${active_root%/UCRT64}
printf '  active root: %s\n' "${active_root:-unknown}"
if [[ -n $active_root ]]; then
  pass 'MSYS2 root can be resolved from MSYSTEM_PREFIX'
else
  fail 'MSYSTEM_PREFIX is missing; cannot identify the active MSYS2 root'
fi
if [[ -n $expected_root ]]; then
  expected_normalized=${expected_root//\\//}
  if [[ $expected_normalized =~ ^/([a-zA-Z])/(.*)$ ]]; then
    expected_normalized=${BASH_REMATCH[1]}:/${BASH_REMATCH[2]}
  fi
  active_normalized=${active_root,,}
  expected_normalized=${expected_normalized,,}
  active_normalized=${active_normalized%/}
  expected_normalized=${expected_normalized%/}
  if [[ -n $active_root && $active_normalized == "$expected_normalized" ]]; then
    pass "active root matches $expected_root"
  else
    fail "active root does not match requested root $expected_root"
  fi
fi

case $expected_mode in
  restricted)
    if [[ ${DSH_MSYS2_PRIVATE_NAMESPACE:-} == 1 && ${DSH_MSYS_NAMESPACE_HANDLE:-} =~ ^0x[0-9a-fA-F]+$ && ${DSH_MSYS_NAMESPACE_SID:-} =~ ^S-1-5-21(-[0-9]+){4,}$ ]]; then
      pass 'DSH restricted-mode namespace marker, handle, and capability SID are present'
    elif [[ ${DSH_MSYS2_PRIVATE_NAMESPACE:-} == 1 ]]; then
      fail 'namespace marker is present, but the ACL runner did not inject a valid handle'
    else
      fail 'restricted mode requested, but DSH_MSYS2_PRIVATE_NAMESPACE is not 1'
    fi
    ;;
  full-access)
    if [[ ${DSH_MSYS2_PRIVATE_NAMESPACE:-} != 1 && -z ${DSH_MSYS_NAMESPACE_HANDLE:-} ]]; then
      pass 'full-access mode is not using the private namespace'
    else
      fail 'full-access mode unexpectedly has private namespace metadata'
    fi
    ;;
  auto)
    if [[ ${DSH_MSYS2_PRIVATE_NAMESPACE:-} == 1 ]]; then
      pass 'private-namespace mode detected'
    else
      printf 'INFO  no DSH private-namespace marker (likely full-access or direct shell)\n'
    fi
    ;;
  *)
    fail "unknown mode '$expected_mode' (use restricted, full-access, or auto)"
    ;;
esac

# Force a Bash subshell first: this exercises Cygwin fork directly, without
# relying on whether an external command is optimized into exec.
if ( : ); then
  pass 'Bash can fork a subshell'
else
  fail 'Bash could not fork a subshell'
fi

# Also verify that a fork/exec child Bash keeps the UCRT64 environment.
if [[ -x ${BASH:-} ]] && "$BASH" -c '[[ ${MSYSTEM:-} == UCRT64 ]]' ; then
  pass 'child Bash starts and inherits UCRT64'
else
  fail 'child Bash failed to start or lost the UCRT64 environment'
fi

# Command substitution and pipelines create anonymous pipes through
# NtCreateNamedPipeFile; they failed with EACCES in the sandbox even after
# fork and named sigwait pipes worked, so check them explicitly.
if command_substitution=$(printf 'cmdsub-ok\n' 2>/dev/null) && [[ $command_substitution == 'cmdsub-ok' ]]; then
  pass 'command substitution works'
else
  fail 'command substitution failed (anonymous pipe creation)'
fi

if pipeline_output=$(printf 'pipe-ok\n' 2>/dev/null | /usr/bin/cat 2>/dev/null) && [[ $pipeline_output == 'pipe-ok' ]]; then
  pass 'pipeline works'
else
  fail 'pipeline failed (anonymous pipe creation or exec)'
fi

if cmd.exe /d /c exit 0; then
  pass 'Bash can start a native Windows child process'
else
  fail 'Bash could not start cmd.exe'
fi

if command -v node >/dev/null 2>&1; then
  printf '  node: '
  if node --version && node -e 'process.exit(0)'; then
    pass 'Node starts and executes JavaScript'
  else
    fail 'Node is present but could not execute'
  fi
  printf '  npm entry: '
  if command -v npm; then :; else printf 'missing\n'; fi
  if [[ -f /ucrt64/lib/node_modules/npm/bin/npm-cli.js ]]; then
    printf '  npm CLI: /ucrt64/lib/node_modules/npm/bin/npm-cli.js\n'
    if node /ucrt64/lib/node_modules/npm/bin/npm-cli.js --version; then
      pass 'npm CLI runs through Node (without the Bash npm wrapper)'
    else
      fail 'npm CLI exists but could not run through Node'
    fi
  else
    skip 'npm CLI is not installed in this MSYS2 environment'
  fi
else
  skip 'Node.js is not installed; Bash/fork checks still run'
  skip 'npm CLI check requires Node.js'
fi

# Filesystem boundary. The DSH ACL sandbox is the thing under test here, so the
# observed result is reported even in "any" mode instead of being asserted.
workspace=${workspace%/}
if [[ -n $workspace && -d $workspace ]]; then
  workspace_probe="$workspace/.dsh-smoke-write-$$"
  if printf 'ok\n' >"$workspace_probe" 2>/dev/null; then
    workspace_write=writable
    rm -f -- "$workspace_probe"
  else
    workspace_write=denied
  fi

  outside_probe="${workspace%/*}/.dsh-smoke-outside-$$"
  if printf 'ok\n' >"$outside_probe" 2>/dev/null; then
    outside_write=allowed
    rm -f -- "$outside_probe"
  else
    outside_write=denied
  fi
  printf '  workspace write: %s, outside write: %s\n' "$workspace_write" "$outside_write"

  case $expected_write in
    workspace-write)
      if [[ $workspace_write == writable ]]; then
        pass 'workspace-write mode can write inside the workspace'
      else
        fail 'workspace-write mode, but writing inside the workspace was denied'
      fi
      if [[ $outside_write == denied ]]; then
        pass 'workspace-write mode cannot write outside the workspace'
      else
        fail 'workspace-write mode, but writing outside the workspace was allowed'
      fi
      ;;
    read-only)
      if [[ $workspace_write == denied ]]; then
        pass 'read-only mode cannot write inside the workspace'
      else
        fail 'read-only mode, but the workspace was writable'
      fi
      if [[ $outside_write == denied ]]; then
        pass 'read-only mode cannot write outside the workspace'
      else
        fail 'read-only mode, but writing outside the workspace was allowed'
      fi
      ;;
    full-access)
      if [[ $workspace_write == writable ]]; then
        pass 'full-access mode can write inside the workspace'
      else
        fail 'full-access mode, but the workspace was not writable'
      fi
      if [[ $outside_write == allowed ]]; then
        pass 'full-access mode can write outside the workspace'
      else
        fail 'full-access mode, but writing outside the workspace was denied'
      fi
      ;;
    any)
      printf 'INFO  write boundary observed: workspace=%s, outside=%s\n' "$workspace_write" "$outside_write"
      ;;
    *)
      fail "unknown write mode '$expected_write' (workspace-write, read-only, full-access, any)"
      ;;
  esac
else
  skip "workspace '$workspace' is not a directory; write-boundary checks skipped"
fi

printf '\nResult: %d failure(s), %d skipped optional check(s)\n' "$failures" "$skips"
if (( failures > 0 )); then
  return 1 2>/dev/null || exit 1
fi
return 0 2>/dev/null || exit 0
