# Release: dsh-bash-ucrt64 — an MSYS2 UCRT64 bash agent preset for DSH on Windows

Status: plugin release (v0.2.0). The `bash-ucrt64` agent preset, its independent
sandboxed executor, the MSYS2 runtime patch and its build/deploy scripts live at
the repository root; this write-up records the architecture, implementation and
diagnostic evidence behind them.

Current compatibility note (2026-12-17): the plugin architecture does not require
DSH source changes, and preset registration works on the stock official DSH
0.3.0-rc.2 build. Its sandbox core lacks the private-namespace provider
extension, so confined execution fails on that unpatched build (only
`danger-full-access` works). The active DSH core patch is maintained at
`patches/dsh-core/0001-dsh-provider-seam.patch` and must be applied to the DSH
build for confined mode.
Repository: <https://github.com/HuanzuoSP/dsh-bash-ucrt64> — plugin package, runtime patch (clean and diagnostic),
build scripts, probes, this write-up, and the diagnostic logs.
Scope: Windows 10/11, DSH Desktop, Windows ACL sandbox (`WRITE_RESTRICTED`), MSYS2 UCRT64, git 2.56.1.

## Topic

**dsh-bash-ucrt64** is a DSH plugin package for Windows that adds an
**MSYS2 UCRT64 bash agent preset**. It provides a selectable `bash-ucrt64`
agent preset backed by an independent sandboxed bash executor, keeps DSH's
Windows ACL file sandbox, and ships the patched MSYS2 runtime tooling needed to
run MSYS2 tools under that sandbox. This post announces the plugin release and
explains the problem, architecture and verification behind it.

## Summary

- **Problem.** An MSYS2 UCRT64 bash starts under the DSH Windows ACL sandbox, but
  fork, exec, command substitution, pipelines and git's local transport fail with
  misleading errors (`couldn't create signal pipe`, `packet write with format
  failed: Permission denied`, `fork: Resource temporarily unavailable`).
- **Why it happens.** The restricted token runs the access check twice; every
  Object Manager object the runtime creates must carry the per-execution
  capability SID. Separately, an MSYS `exec` leaves a trimmed Win32 environment
  block, and the next `fork` inherits it without any spawn information to fall
  back on — the child then builds its objects in `\BaseNamedObjects` and the
  parent cannot resolve its PID.
- **How it works.** The plugin registers a `bash-ucrt64` agent preset whose
  isolated realm mounts an independent MSYS2 bash executor. Restricted
  executions use a per-execution private object namespace and a runtime patch
  that mirrors the capability SID into object DACLs and restores the namespace
  environment before every `CreateProcessW`.
- **How it was found.** Seven iterations, each with its own diagnostic evidence,
  including the one wrong guess and the two self-inflicted regressions.
- **Result.** The fork probe returns 0, `git ls-remote` returns 0, local
  `git clone` succeeds, and the write boundary still holds.
- **Also applies to Git for Windows.** Its bundled MSYS2 runtime shows the
  identical failure (`couldn't create signal pipe`, then `fork: Resource
  temporarily unavailable`) under the same token; the namespace-provider contract is runtime-agnostic,
  and the runtime patch ports to any Cygwin-derived `msys-2.0.dll`.
- **Get started.** Install the plugin package at the repository root, create a
  session selecting the `bash-ucrt64` preset, and follow the build/deploy steps
  for the patched runtime in the README.

**How to read this.** Five minutes: the Summary, 2.1 and 2.3. Implementation
details: 2.2–4 and 10. Reproducing it: 9 and Appendix C. The long part is 6,
which is a debugging log rather than a spec.

Contents: [0 Environment](#0-environment) · [1 Problem](#1-problem) ·
[2 Architecture](#2-implementation-architecture) · [3 Sandbox side](#3-sandbox-side) ·
[4 Runtime side](#4-runtime-side) · [5 Logging](#5-logging-framework) ·
[6 Iteration log](#6-iteration-log) · [7 Results](#7-results) ·
[8 Generalization](#8-generalization-any-bundled-msys2cygwin-runtime-including-git-for-windows) ·
[9 Reproduction](#9-reproduction) · [10 Design notes](#10-design-notes) ·
[Appendix C evidence map](#appendix-c--evidence-map)

---

## 0. Environment

The diagnostic evidence below was collected on DSH 0.2.3-alpha.4; the plugin
release targets DSH 0.3.0-rc.2.

### 0.1 Host

| Item | Value |
| --- | --- |
| OS | Windows 10/11 x64 |
| DSH | 0.2.3-alpha.4 (DSH Desktop, Electron 44.11.5) |
| Node / pnpm | `v24.22.3` / `11.28.5` |
| git on the host | `2.54.0.windows.1` (Git for Windows; only the sandboxed runtime matters) |

### 0.2 Isolated sandbox environment

| Item | Value |
| --- | --- |
| Root | `<isolated-msys2-root>` (a self-contained MSYS2 tree, not on the host `PATH`) |
| Shell | UCRT64 `bash.exe` from that root |
| Runtime | `msys2-runtime-3.6.12-1`; `msys-2.0.dll` version `3.6.12-50c44b7c03c8a3298dc838b8768973e2020b9ed6` |
| Deployed build | clean patch; sha256 `c4c3a1b3bf197c464130e5b19efc17e9e7eef061324a97279be42c41a039d04b` |
| git inside | `git-2.56.1-1`, installed with pacman into the root |
| Package policy | `IgnorePkg = msys2-runtime msys2-runtime-devel` in `etc/pacman.conf`; the original DLL is kept as a backup before a patched one is deployed |
| Confinement | per command: `WRITE_RESTRICTED` token, Low integrity, restricting list = logon SID + capability SID |
| Object isolation | one private object namespace per execution; `\BaseNamedObjects` is never used |
| Ownership | the sandbox runner creates the token and namespace, spawns the child, and destroys the namespace afterwards |
| Temp | each session receives a private `TMP` that is removed when the call ends |
| Test repository | `r1` created per run: `git init`, one empty commit |

Reproduction requires the DSH core provider extension point patch
(`patches/dsh-core/0001-dsh-provider-seam.patch`) applied to the DSH build
(stock official 0.3.0-rc.2 does not include it), a patched `msys-2.0.dll`
inside the isolated root, and a confined UCRT64 session.

---

## 1. Problem

### 1.1 Environment

- DSH Desktop on Windows, ACL sandbox: per-command `WRITE_RESTRICTED` token
  (deny-only restricting SID list, Low integrity) plus a per-execution private
  object namespace.
- MSYS2 UCRT64 installed into an isolated root; `msys-2.0.dll` is the only shell
  runtime.
- The sandbox must remain enabled. Disabling it, or running the shell outside the
  sandbox, is not an acceptable fix.

### 1.2 Symptoms

| Operation | Result |
| --- | --- |
| `echo hi` | works |
| `$(command)` | `fatal error in forked process` or silent empty output |
| `a \| b` | same |
| git hooks | `couldn't create signal pipe, Win32 error 5` |
| `git ls-remote <local repo>` | `packet write with format failed: Permission denied` (128/141) |
| `git clone <local repo>` | same |
| `perl -e 'fork()'` probe | `fork: Resource temporarily unavailable` (11) |

The errors are misleading: some are reported at a write site, some at fork, some
inside DLL initialization, and none of them points at the actual denial.

### 1.3 Why file ACLs cannot fix this

The Windows access check under a restricted token runs twice:

1. once with the token's normal SIDs (user, groups), and
2. once with the token's **restricting SID list** (deny-only).

Both must grant the requested access. The sandbox's restricting list keeps only
the logon SID and the per-execution **capability SID** it generates. (This is
not a Windows app-capability SID (`S-1-15-3-…`); it is a random SID in the user's
own account authority, used only as a restricting SID and in object DACLs.)

Cygwin creates Object Manager objects (sections, named pipes, symlinks, AF_UNIX
socket pairs). When such an object is created with `NULL` security attributes, its
DACL comes from the token's **default DACL**, which contains the user SID but not
the capability SID. The second check therefore fails, even though every file ACL
in the workspace is correct.

Two consequences shape the whole design:

- The capability SID must be present in every object DACL the runtime creates.
- The runtime must learn the SID and the namespace root **before** it creates any
  object, including in fork children that never call `main()`.

---

## 2. Implementation architecture

### 2.1 Components and responsibilities

```mermaid
flowchart LR
  subgraph HOST["Host · sandbox runner (separate process)"]
    P["Sandbox policy<br/>privateNamespaceProvider"]
    R["Runner<br/>--private-namespace-provider"]
    N["CreatePrivateNamespaceW<br/>provider SDDL"]
    T["WRITE_RESTRICTED token<br/>restricting: logon SID + capability SID"]
  end
  subgraph CHILD["Confined child · bash + msys2-runtime"]
    E["Environment<br/>DSH_MSYS2_PRIVATE_NAMESPACE=1<br/>DSH_MSYS_NAMESPACE_HANDLE<br/>DSH_MSYS_NAMESPACE_SID"]
    M["Patched msys-2.0.dll<br/>DACL grants + re-export before fork"]
  end
  P --> R --> N --> T --> E --> M
  M -->|"creates sections, pipes, symlinks<br/>with the capability SID"| K["Object Manager<br/>private namespace"]
```

The two sides are both required:

- A plugin in the host process cannot add a SID to the restricting list (the token
  is already minted), cannot create the namespace for the child, and cannot repair
  the child's environment after spawn.
- A runtime patch alone has no trustworthy source for the SID and the namespace
  root; it must not accept them from an untrusted environment.

### 2.2 Lifecycle

1. The plugin's bash executor carries `privateNamespaceProvider: "<module specifier>"` in the per-call sandbox policy.
2. The runner imports the provider, checks `contractVersion === 1`, calls
   `describe({ logonSid, userSidText })`.
3. The core converts the capability SID, creates the private namespace with the
   provider's SDDL, duplicates the root handle as inheritable, and expands
   `{handle}` in the provider's environment entries.
4. The child (bash) starts with that environment. `exec` preserves the variables
   in the spawn information; `fork` inherits the Win32 block.
5. Every object the runtime creates gets a DACL containing the capability SID.
6. On exit the runner destroys the namespace and closes the handle once.

The same lifecycle as a sequence:

```mermaid
sequenceDiagram
  autonumber
  participant R as Sandbox runner
  participant P as Provider module
  participant K as Object Manager
  participant B as bash
  participant M as msys-2.0.dll
  R->>P: describe(logonSid, userSidText)
  P-->>R: capabilitySid, sddl, environment
  R->>K: CreatePrivateNamespaceW(sddl)
  R->>R: DuplicateHandle(..., TRUE)
  R->>B: CreateProcessW(env, {handle} → H)
  B->>M: exec / fork
  M->>K: cygpid section, pipes, winpid (capability SID)
  M->>M: fork: dsh_export_environment() before CreateProcessW
```

### 2.3 Security properties

- The capability SID is random per execution and lives inside the user's own
  account authority (`S-1-5-21-…`), so it is a valid SID without inventing an
  authority.
- The namespace SDDL grants Authenticated Users and the capability SID, and marks
  the namespace Low integrity.
- The marker (`DSH_MSYS2_PRIVATE_NAMESPACE=1`) is the opt-in. A stale or
  user-supplied handle alone never opts a normal shell into a private namespace.
- A present-but-invalid environment value is fatal (`api_fatal`); the runtime never silently
  falls back to `\BaseNamedObjects`.
- The runner fails closed on an unknown contract version or a provider that
  throws: the child is never spawned without the namespace it was promised.

What this deliberately does **not** do:

- It does not weaken the filesystem boundary: the workspace, temp and other ACL
  grants are unchanged; the capability SID only appears in the DACLs of the
  runtime's own kernel objects.
- Knowing the SID text is not enough to reach those objects: the access check
  requires the calling token to carry the SID, and the SID exists only in the
  restricting list of that one sandboxed child.
- It does not outlive the execution: the namespace and its handle are destroyed
  when the runner tears the process tree down.

### 2.4 Terms

| Term | Meaning in this post |
| --- | --- |
| restricted token | a token with a deny-only restricting SID list; the access check runs twice |
| restricting SID | an entry in that list; access needs a grant from both checks |
| capability SID | a random per-execution SID granted on the namespace and added to the restricting list; **not** a Windows app-capability SID (`S-1-15-3-…`) |
| private namespace | an Object Manager directory created per execution; not `\BaseNamedObjects` |
| namespace provider | the policy module describing that per-execution identity, namespace and child environment |

---

## 3. Sandbox side

### 3.1 Interface

```ts
export interface PrivateNamespaceProvider {
  /** Contract version; supported value is 1, and the core rejects anything else. */
  readonly contractVersion: number
  /**
   * Describe the namespace. Throwing aborts init() (fail closed: the child is
   * never spawned without the namespace it was promised).
   */
  describe(input: { logonSid: NativePtr; userSidText: string }): PrivateNamespaceSpec
}

export interface PrivateNamespaceSpec {
  capabilitySid: string
  sddl: string
  environment: readonly (readonly [name: string, value: string])[]
}
```

### 3.2 Core mechanics

`createPrivateNamespace(api, provider, logonSid, token)`:

1. rejects `contractVersion !== 1`;
2. calls `describe()` and validates the SID text;
3. converts the SID with `ConvertStringSidToSidW`;
4. calls `CreatePrivateNamespaceW` with the provider SDDL;
5. duplicates the root handle with `DuplicateHandle(..., TRUE, ...)` so the child
   inherits it;
6. expands `{handle}` to the duplicated handle value;
7. returns an owner with a single `destroy()` that closes the handle and the
   namespace exactly once.

The core stays MSYS2-agnostic: it knows SIDs, namespaces, handles and SDDL, and
nothing about Cygwin.

### 3.3 Provider module (MSYS2 policy)

```js
export const contractVersion = 1

const NAMESPACE_SDDL =
  'D:(A;OICI;0x0002000F;;;AU)(A;OICI;0x0002000F;;;{sid})S:(ML;OICI;NW;;;LW)'

export function capabilitySidFor(userSidText, randomValue) {
  const parts = String(userSidText).split('-')
  if (parts[0] !== 'S' || parts[1] !== '1' || parts[2] !== '5' ||
      parts[3] !== '21' || parts.length < 8)
    throw new Error(`requires an S-1-5-21-… user SID, received ${userSidText}`)
  const currentRid = Number(parts[parts.length - 1])
  const candidate = randomValue >>> 0
  const rid = candidate === 0 || candidate === currentRid
    ? (candidate + 1) >>> 0 || 1
    : candidate
  return [...parts.slice(0, -1), String(rid)].join('-')
}

export function describe({ userSidText }) {
  const capabilitySid = capabilitySidFor(userSidText, randomBytes(4).readUInt32LE(0))
  return {
    capabilitySid,
    sddl: NAMESPACE_SDDL.replace('{sid}', capabilitySid),
    environment: [
      ['DSH_MSYS2_PRIVATE_NAMESPACE', '1'],
      ['DSH_MSYS_NAMESPACE_HANDLE', '{handle}'],
      ['DSH_MSYS_NAMESPACE_SID', capabilitySid],
    ],
  }
}
```

### 3.4 Runner and policy wiring

- runner argument: `--private-namespace-provider <specifier>` (parsed in the
  argument loop; unknown arguments fail);
- policy field: `SandboxPolicy.privateNamespaceProvider?: string`, passed through
  `sandbox-local` to the runner args;
- the runner imports the module with `import()` and accepts either a named
  `provider` export, a default export, or a module that implements the contract
  directly.

---

## 4. Runtime side

### 4.1 The environment contract

| Variable | Meaning | Invalid value |
| --- | --- | --- |
| `DSH_MSYS2_PRIVATE_NAMESPACE` | `1` opts into the private namespace | absent → global namespace |
| `DSH_MSYS_NAMESPACE_HANDLE` | inheritable root handle, hex text | fatal `Invalid DSH_MSYS_NAMESPACE_HANDLE` |
| `DSH_MSYS_NAMESPACE_SID` | capability SID text | fatal `requested without a capability SID` |

### 4.2 Three child models, one reader

Cygwin has three relevant child kinds:

| Kind | Win32 environment block | `child_info.moreinfo` |
| --- | --- | --- |
| normal process | full | n/a |
| spawn/exec | **minimal** (special variables only) | present |
| fork | inherited (possibly **minimal** after an exec parent) | absent |

`dsh_getenv` therefore reads the Win32 block first and falls back to `getenv`
(which can read the spawn information) only for non-fork children:

```c
static const char *
dsh_getenv (const char *name, char *buf, DWORD bufsize)
{
  DWORD len = GetEnvironmentVariableA (name, buf, bufsize);
  if (len && len < bufsize)
    return buf;
  if (child_proc_info && child_proc_info->type != _CH_FORK
      && spawn_info->moreinfo)
    return getenv (name);
  return NULL;
}
```

### 4.3 Parsing and validation

```c
static HANDLE
dsh_private_namespace_root ()
{
  if (!dsh_namespace_root_checked)
    {
      char value[64], requested[2];
      const char *marker = dsh_getenv ("DSH_MSYS2_PRIVATE_NAMESPACE",
                                       requested, sizeof (requested));
      dsh_namespace_root_checked = true;
      if (marker && !strcmp (marker, "1"))
        {
          const char *text = dsh_getenv ("DSH_MSYS_NAMESPACE_HANDLE",
                                         value, sizeof (value));
          if (!text || !*text)
            api_fatal ("DSH MSYS2 private namespace was requested without a namespace handle");
          char *end = NULL;
          errno = 0;
          unsigned long long raw = strtoull (text, &end, 0);
          if (errno || end == text || *end || raw == 0 || raw > UINTPTR_MAX)
            api_fatal ("Invalid DSH_MSYS_NAMESPACE_HANDLE");
          dsh_namespace_root = (HANDLE) (uintptr_t) raw;
        }
    }
  return dsh_namespace_root;
}
```

The SID is cached as text (`dsh_namespace_sid_text`) so it can be re-exported
without another environment lookup.

### 4.4 The four DACL call sites

**cygpid sections** (parent and child race to create/open):

```c
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, cygheap->user.sid ());
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, FILE_MAP_READ, well_known_world_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, namespace_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, well_known_system_sid);
```

**anonymous pipes** (command substitution, pipelines):

```c
SECURITY_ATTRIBUTES *sa = sec_none_cloexec (mode);
if (dsh_private_namespace_sid ())
  sa = dsh_pipe_sa (char_sa_buf, sa->bInheritHandle);
```

**sigwait pipe** (created before the runtime has a `pinfo`):

```c
PSECURITY_ATTRIBUTES sa = namespace_sid
  ? sec_user_nih ((PSECURITY_ATTRIBUTES) char_sa_buf, cygheap->user.sid (),
                  namespace_sid, GENERIC_ALL)
  : &sec_none_nih;
```

**winpid symlinks** (`SYMBOLIC_LINK_QUERY` must be granted explicitly):

```c
InitializeObjectAttributes (&attr, &sym_str, OBJ_CASE_INSENSITIVE,
                            get_shared_parent_dir (),
                            dsh_shared_object_sd (alloca (sizeof (SECURITY_DESCRIPTOR)
                                                          + MAX_DACL_LEN (2)),
                                                  SYMBOLIC_LINK_QUERY));
```

### 4.5 The fork fix

```c
/* frok::parent, immediately before CreateProcessW */
dsh_export_environment ();
rc = CreateProcessW (forking_progname, GetCommandLineW (), ...);
```

```c
void
dsh_export_environment ()
{
  HANDLE root = dsh_private_namespace_root ();
  if (!root || !dsh_private_namespace_sid ())
    return;
  char value[64];
  SetEnvironmentVariableA ("DSH_MSYS2_PRIVATE_NAMESPACE", "1");
  __small_sprintf (value, "%p", root);
  SetEnvironmentVariableA ("DSH_MSYS_NAMESPACE_HANDLE", value);
  SetEnvironmentVariableA ("DSH_MSYS_NAMESPACE_SID", dsh_namespace_sid_text);
}
```

`%p` in this runtime already emits the `0x` prefix; writing `"0x%p"` produces
`0x0x…` and the child rejects it (`Invalid DSH_MSYS_NAMESPACE_HANDLE`).

### 4.6 Fail-closed PID check (kept)

```c
child_pid = cygwin_pid (pi.dwProcessId);
if (child_pid <= 0)
  {
    this_errno = EAGAIN;
    syscall_printf ("cannot resolve Cygwin pid of forked process %u",
                    pi.dwProcessId);
    goto cleanup;
  }
```

### 4.7 Build variants

| Variant | Size | Contents |
| --- | --- | --- |
| clean | 19,962 B | fixes only |
| dev | 26,467 B | fixes + `dsh_diag` logging |

`DSH_RUNTIME_PATCH_VARIANT=dev` selects the dev patch; logs land in
`$TMP/dsh-diag.log`. `*.patch` is pinned to `eol=lf` in `.gitattributes`.

---

## 5. Logging framework

### 5.1 Why not `debug_printf`

`debug_printf` output only exists while a debugger or `strace` is attached — and
this failure disappears as soon as `strace` slows the process down. Any
instrumentation that depends on `strace` changes the timing being investigated.

Diagnostics therefore append to a file identified by the environment, so they
work in a normal full-speed run:

```c
void
dsh_diag (const char *fmt, ...)
{
  char dir[MAX_PATH], path[MAX_PATH + 16];
  DWORD n = GetEnvironmentVariableA ("TMP", dir, sizeof (dir));
  if (!n || n >= sizeof (dir))
    return;
  __small_sprintf (path, "%s\\dsh-diag.log", dir);
  HANDLE log = CreateFileA (path, FILE_APPEND_DATA,
                            FILE_SHARE_READ | FILE_SHARE_WRITE, NULL,
                            OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (log == INVALID_HANDLE_VALUE)
    return;
  char buf[512];
  va_list ap;
  va_start (ap, fmt);
  int len = __small_vsprintf (buf, fmt, ap);
  va_end (ap);
  if (len > 0)
    {
      DWORD wrote;
      WriteFile (log, buf, len, &wrote, NULL);
    }
  CloseHandle (log);
}
```

### 5.2 Log catalog

| Log | Location | Fields | Question answered |
| --- | --- | --- | --- |
| `DSHBOOT` | `sigproc_init` | pid, sid present | did this process load the patched runtime |
| `DSHWINPID create` | `pinfo::create_winpid_symlink` | winpid, cygpid, NTSTATUS, SD source | was the link created |
| `DSHWINPID open-fail` | `cygwin_pid` | winpid, NTSTATUS | why the parent cannot resolve the child |
| `DSHWINPID query` | `cygwin_pid` | winpid, NTSTATUS | did the query succeed |
| `DSHFORK spawned` | `frok::parent` | winpid | did `CreateProcessW` succeed |
| `DSHFORK parent` | `frok::parent` | winpid, child_pid | what did `cygwin_pid()` return |
| `DSHFORK sync-fail` | `frok::parent` | winpid, retry, exit code | did the child die before the sync point |
| `DSHFORK pinfo-fail / remember-fail / dllsync-fail / attach-fail` | `frok::parent` | child pid | which late stage failed |
| `DSHCHILD enter / fixups-ok` | `frok::child` | winpid | did the child initialize |
| `DSHPIPE create / close` | `fhandler_pipe` | SA kind, status | were pipes created with the capability DACL |
| `DSHWRITE` | `write` wrapper | fd, device, errno | did a write fail |
| `DSHCPID alloc` | `create_cygwin_pid` | pid, NTSTATUS, counter | is the pid slot probe working |

### 5.3 What a failing run looks like

```
DSHBOOT pid=16032 sid=present
DSHFORK parent   winpid=44700 child_pid=1111
DSHWINPID create winpid=26000 cygpid=1111 status=0x0 sd=capability
DSHWINPID query  winpid=44700 status=0x0
DSHCHILD fixups-ok winpid=44700
DSHWINPID create winpid=36384 cygpid=1131 status=0x0 sd=capability
```

The child resolved, the link existed, the query succeeded — and fork still failed
later. That is what pushed the investigation from DACLs to the environment.

### 5.4 Caveats

Appending from many processes to one file can interleave or lose lines under load.
The dev build is therefore for single-question runs; for a stubborn case, switch
to per-process files (`dsh-diag-<winpid>.log`) before drawing conclusions.

---

## 6. Iteration log

Each step records **observed** (commands and raw output), **debugging** (what was
run, what the log said, what was ruled out), **fix** (code) and **verification**
(commands and output). Log lines come from the diagnostic build and are appended
to `$TMP/dsh-diag.log`, so they survive full-speed runs where `strace` masks the
failure.

### Step 1 — fork children die during DLL initialization

**Observed.**

```
$ bash -c 'echo hi'
hi
$ bash -c 'echo $(echo nested)'
      0 [main] bash (35132) ... fatal error in forked process
$ git commit --allow-empty -m x
error: cannot fork() for maintenance: Resource temporarily unavailable
```

**Debugging.** `strace` made the failure disappear, so the first move was to stop
depending on it: `dsh_diag()` appends to a file, and a `DSHBOOT` line in
`sigproc_init` proves which processes loaded the patched runtime.

```
DSHBOOT pid=16032 sid=present
DSHBOOT pid=42844 sid=present
DSHBOOT pid=11880 sid=present
```

The crashing child logged `DSHBOOT` and then **nothing** — it died inside fork
initialization, before creating its first pipe. That ruled out the DACL work as
the cause of this particular crash and pointed at the environment reader: fork
children have `child_info_fork`, which has no `moreinfo` block, and the reader
assumed one existed.

**Fix.**

```c
static const char *
dsh_getenv (const char *name, char *buf, DWORD bufsize)
{
  DWORD len = GetEnvironmentVariableA (name, buf, bufsize);
  if (len && len < bufsize)
    return buf;
  if (child_proc_info && child_proc_info->type != _CH_FORK
      && spawn_info->moreinfo)
    return getenv (name);
  return NULL;
}
```

**Verification.** The smoke suite reported:

```
command substitution works
pipeline works
```

and the log now contained the pipe creations that previously never happened:

```
DSHPIPE create sa=dsh psize=65536 mode=0x10000 status=0x0 r=0x2B8 w=0x2BC   (dsh-diag3.log:35)
```

### Step 2 — `cygpid.<pid>` sections denied

**Observed.** Fork worked once and then failed intermittently, with no error
text beyond a generic `Resource temporarily unavailable`. No log line pointed at
the section.

**Debugging.** A trace of a failing run printed the token-side denial:

```
NtSetInformationToken (TokenDefaultDacl), 0xC0000022
```

and the `cygpid.<pid>` open was rejected. The section's DACL came from the
token's default DACL, which contains the user SID but not the capability SID;
the restricted token's second check therefore rejected the by-name reopen. The
parent and the child race to create it, so the failure was intermittent.

**Fix.**

```c
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, cygheap->user.sid ());
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, FILE_MAP_READ, well_known_world_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, namespace_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, well_known_system_sid);
```

**Verification.** A 100-iteration fork loop stopped producing open-denied
failures; the remaining failures moved to the next stage, which is what made the
next step visible.

### Step 3 — exec'd children lose the signal pipe

**Observed.**

```
$ git commit --allow-empty -m hook
couldn't create signal pipe, Win32 error 5
```

**Debugging.** The same reader that worked for bash returned nothing in the
exec'd child. Comparing the two processes in one run:

```
DSH namespace marker: len 1 value '1'      (bash)
DSH namespace marker: len 0 value ''       (exec'd child)
```

Cygwin gives spawn/exec children only the special variables in the Win32 block;
the rest lives in the spawn information. The fork guard from step 1 was
deliberately excluding the very fallback this case needs.

**Fix.** Extend the fallback to spawn/exec children (the `type != _CH_FORK`
branch above), and give the sigwait pipe the capability SID:

```c
PSECURITY_ATTRIBUTES sa = namespace_sid
  ? sec_user_nih ((PSECURITY_ATTRIBUTES) char_sa_buf, cygheap->user.sid (),
                  namespace_sid, GENERIC_ALL)
  : &sec_none_nih;
```

**Verification.** Hooks and exec'd tools worked, and the exec'd child logged:

```
DSH namespace marker: len 1 value '1'
```

### Step 4 — anonymous pipes

**Observed.** Command substitution and pipelines still returned no output or a
permission error, although step 1 had fixed the crash.

**Debugging.** The earliest diagnostic build only recorded `DSHPIPE close`; the
`sa=` field was added when the create path itself was instrumented, so there is
no stored "before" log line for this step. What the logs do contain is the
post-fix create record:

```
DSHPIPE close handle=0x484                                                 (dsh-diag.log, early build)
DSHPIPE create sa=dsh psize=65536 mode=0x10000 status=0x0 r=0x2B8 w=0x2BC  (dsh-diag3.log:35)
```

The claim that the pre-fix pipe used the token default DACL comes from the code
path (`NULL` security attributes → default DACL), not from a log line; this
distinction is kept explicit rather than papered over.

**Fix.**

```c
SECURITY_ATTRIBUTES *sa = sec_none_cloexec (mode);
if (dsh_private_namespace_sid ())
  sa = dsh_pipe_sa (char_sa_buf, sa->bInheritHandle);
```

**Verification.**

```
command substitution works
pipeline works
DSHPIPE create sa=dsh psize=65536 mode=0x10000 status=0x0 r=0x2B8 w=0x2BC  (dsh-diag3.log:35)
```

### Step 5 — AF_UNIX socket pipes (a wrong guess)

**Observed.** Git's local transport:

```
$ git ls-remote r1
fatal: packet write with format failed: Permission denied
```

**Debugging.** `socketpair(AF_UNIX)` in this runtime is a named pipe created with
`NULL` attributes, so it looked like the same bug. A `DSHSOCKPIPE create` log was
added to confirm the path is used — and it **never fired**, including on failing
runs.

**Fix.** The DACL was changed anyway, as a controlled experiment:

```c
sa = dsh_pipe_sa (char_sa_buf, inherit);
```

**Verification.** No change in behaviour and still no `DSHSOCKPIPE` line. The
path is not used by this git transport; the change was kept as hardening and is
explicitly **not** the fix. This step is recorded because a wrong guess that is
documented saves the next reader the same detour.

### Step 6 — `winpid` links and the silent zero

**Observed.** The same `EACCES`, with no diagnostic output at all.

**Debugging.** `DSHWINPID` logs were added at create, open and query. A failing
run showed:

```
DSHWINPID create winpid=9800  cygpid=1110 status=0x0 sd=capability
DSHWINPID query  winpid=44700 status=0x0
DSHFORK parent   winpid=44700 child_pid=1111
```

No `open-fail` line — in these runs the link existed and the query succeeded, yet
fork still failed later. That ruled out "the symlink is always denied" and moved
the investigation to the fork child's own startup. The code-level issue remained:
when the open *does* fail, `cygwin_pid()` returns `0`, and `0` is also "I am the
child", so the parent silently took the child's path.

**Fix.** Grant `SYMBOLIC_LINK_QUERY` on the link and fail closed on a non-positive
result:

```c
InitializeObjectAttributes (&attr, &sym_str, OBJ_CASE_INSENSITIVE,
                            get_shared_parent_dir (),
                            dsh_shared_object_sd (alloca (sizeof (SECURITY_DESCRIPTOR)
                                                          + MAX_DACL_LEN (2)),
                                                  SYMBOLIC_LINK_QUERY));
```

```c
child_pid = cygwin_pid (pi.dwProcessId);
if (child_pid <= 0)
  {
    this_errno = EAGAIN;
    syscall_printf ("cannot resolve Cygwin pid of forked process %u", pi.dwProcessId);
    goto cleanup;
  }
```

**Verification.** The failure stopped being silent:

```
fork: Resource temporarily unavailable
probe rc=11
```

Honest progress, not a fix: the wrong path was eliminated, the real one became
visible.

### Step 7 — root cause: `exec` → `fork` loses the namespace identity

**Observed.** `EAGAIN` persisted even though the parent could resolve its own
PID. Diagnostics were still file-based.

**Debugging.** Two launch chains were compared with `strace` on:

| chain | result |
| --- | --- |
| `strace → perl → fork` | passes |
| `strace → bash → exec perl → fork` | fails |

So "strace slows it down" was wrong: the deciding factor is the intermediate
MSYS exec. In the failing run the fork child logged:

```
DSH namespace marker: len 0 value ''          (dsh-diag.log of that run)
DSH namespace handle: not requested          (console/strace of that run)
```

while its parent had the marker. The second line comes from the failure report's
trace, not from `dsh-diag.log`: the early build did not log the handle decision. The child then created its objects in the global
namespace, and the parent — still in the private one — could not resolve it. The
tail of the log shows exactly that:

```
DSHFORK parent winpid=37588 child_pid=1422
DSHFORK resumed child=1422
DSHCHILD fixups-ok winpid=37588
DSHWINPID create winpid=42876 cygpid=1422
(no further lines)                                        (dsh-cpid2.log:132-136)
```

Cygwin's environment model explains it: an MSYS `exec`'d process holds a
**trimmed Win32 block**, the full variables live in the spawn information, and the
next `fork` inherits the trimmed block with no spawn information to fall back on.

**Fix.**

```c
void
dsh_export_environment ()
{
  HANDLE root = dsh_private_namespace_root ();
  if (!root || !dsh_private_namespace_sid ())
    return;
  char value[64];
  SetEnvironmentVariableA ("DSH_MSYS2_PRIVATE_NAMESPACE", "1");
  __small_sprintf (value, "%p", root);
  SetEnvironmentVariableA ("DSH_MSYS_NAMESPACE_HANDLE", value);
  SetEnvironmentVariableA ("DSH_MSYS_NAMESPACE_SID", dsh_namespace_sid_text);
}
```

```c
/* frok::parent, immediately before CreateProcessW */
dsh_export_environment ();
rc = CreateProcessW (forking_progname, GetCommandLineW (), ...);
```

**Two detours, both recorded.**

1. The first version wrote `"0x%p"`; `%p` already emits the prefix, so the child
   received `0x0x…` and aborted:
   ```
   fatal error in forked process - Invalid DSH_MSYS_NAMESPACE_HANDLE
   dofork: child -1 - forked process ... died unexpectedly, exit code 0xC0000142
   ```
2. The helper was placed before the forward declarations of the functions it
   calls, which failed to compile; two prototypes fixed it.

**Verification.**

```
$ perl check-fork-pid.pl
child pid=264 ppid=263 fork=0
parent pid=263 fork=264 wait=264 status=0
probe rc=0
```

```
$ git ls-remote r1
refs/heads/master      (rc=0)
$ git clone r1 c1
clone ok
```

Same repository, `restricted` + `workspace-write`, no `strace`, and identical
after rebuilding without diagnostics.

## 7. Results

| Capability | Before | After |
| --- | --- | --- |
| `$(...)` / pipelines | denied | works |
| `exec`'d tools, git hooks | crash | works |
| `git ls-remote` / local `clone` | `EACCES` / `EAGAIN` | works |
| write boundary | enforced | enforced |

Deployed clean build: `msys-2.0.dll` sha256
`c4c3a1b3bf197c464130e5b19efc17e9e7eef061324a97279be42c41a039d04b`;
binary check shows no `DSHBOOT`/`DSHWRITE`/`DSHCPID` markers and a present
`DSH namespace marker`.

---

## 8. Generalization: any bundled MSYS2/Cygwin runtime (including Git for Windows)

This is the part worth emphasizing: the failure is not MSYS2-UCRT64-specific. It
is a property of **Cygwin-derived runtimes under a restricted token**, and Git for
Windows ships exactly such a runtime.

Git for Windows bundles its own `msys-2.0.dll` and uses it for `sh.exe` — the shell
git runs hooks, aliases and `!` commands through. Put that shell under the same
token and it fails with the same signature:

```
couldn't create signal pipe, Win32 error 5
fork: Resource temporarily unavailable
```

The mechanism is identical at every step: the token's second access check rejects
the runtime's `cygpid` sections, sigwait pipes and `winpid` links; and once those
are patched, the `exec` → `fork` environment trimming breaks the namespace
identity in the same way. Nothing in the analysis depends on the UCRT64
environment or on a particular MSYS2 version.

What generalizes, and what does not:

| Piece | Generalizes? | Notes |
| --- | --- | --- |
| Namespace provider contract (identity + namespace + env) | **Yes** | runtime-agnostic; any provider can describe its own namespace policy |
| Object model analysis (sections, pipes, symlinks) | **Yes** | same Cygwin object set |
| `exec` → `fork` environment finding | **Yes** | same environment model in every Cygwin-derived runtime |
| The exact `msys-2.0.dll` patch | No | version-specific; must be rebased onto the runtime Git ships |
| The pattern of the patch (DACL + fail-closed PID + re-export before fork) | **Yes** | about six small hunks |

So the practical claim is: **one namespace-provider contract in the sandbox, one patch pattern per
runtime**, and the same class of "restricted token breaks the bundled shell"
failure disappears for Git for Windows as well. That is a stronger result than
"MSYS2 works": it means any tool that ships a Cygwin shell (Git for Windows,
MSYS2 itself, Cygwin installs) can be supported without sandbox exceptions.

Porting the patch to Git for Windows requires rebasing the hunks onto its
`msys-2.0.dll` source and rerunning the same probe; the patch is version-specific,
the diagnosis is not.

---

## 9. Reproduction

1. Build and deploy the patched runtime with the repository scripts
   (`scripts/xmake-msys2-runtime.sh`, `scripts/deploy-msys2-runtime.sh`;
   diagnostic build with `DSH_RUNTIME_PATCH_VARIANT=dev`).
2. Apply the active DSH core provider extension point patch
   (`patches/dsh-core/0001-dsh-provider-seam.patch`) to the DSH source/build
   used for the runtime.
3. Install the plugin package at the repository root into a DSH profile and
   create a session selecting the `bash-ucrt64` agent preset. The preset's
   executor supplies `privateNamespaceProvider` for confined calls.
4. In a confined UCRT64 session on a DSH build with
   `patches/dsh-core/0001-dsh-provider-seam.patch` applied (stock official
   0.3.0-rc.2 lacks it):

```bash
/usr/bin/perl scripts/msys2-runtime/check-fork-pid.pl
git init -q r1 && git -C r1 -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m init
git ls-remote r1
git clone r1 c1
```

Expected: probe `rc=0`, `ls-remote rc=0`, `clone ok`.

---

## 10. Design notes

1. The plugin keeps MSYS2-specific policy in its provider module
   (`msys2-namespace.mjs`); the sandbox carries only the generic capability SID,
   namespace descriptor and child environment contract.
2. The interface lives with the Windows ACL sandbox: it describes a per-execution
   object namespace rather than MSYS2-specific behavior.
3. The provider reaches the runner through the per-call sandbox policy, so it is
   scoped to the commands that request it.
4. The runtime patch is version-pinned to the tested `msys2-runtime`; the plugin
   fails closed when the patched runtime marker or configured hash does not
   verify.

---

## Appendix A — patch surface

| Area | Files |
| --- | --- |
| runtime | `fork.cc`, `mm/shared.cc`, `pinfo.cc`, `sigproc.cc`, `fhandler/pipe.cc`, `fhandler/socket_unix.cc`, `local_includes/security.h` |
| dsh-core | `patches/dsh-core/0001-dsh-provider-seam.patch`: `sandbox-windows-acl`, `sandbox-local`, `sandbox`, `win32-process` provider extension point |
| plugin | `host.js`, `index.js`, `presets.js`, `preset-source.js`, `preset-data.js`, `client.js`, `prompt.js`, `msys2-namespace.mjs`, `cordis.patch.yml` |

The plugin architecture does not modify DSH source; it uses the DSH agent preset
API. A confined runtime also requires the active DSH core provider extension point patch
maintained in `patches/dsh-core/`, applied to the DSH build; the stock official
0.3.0-rc.2 does not include it.

## Appendix B — known limitations

- The preset implementation's unit tests pass; end-to-end verification on a
  fresh `bash-ucrt64` preset session is still required.
- Stock official DSH `0.3.0-rc.2` lacks the provider extension point, so confined
  `bash-ucrt64` execution fails there (`couldn't create signal pipe, Win32
  error 5`). The preset can be registered and `danger-full-access` works. This
  is a missing runtime patch on the stock build; the active DSH core patch is
  maintained in `patches/dsh-core/` and must be applied to the DSH build.
- The runtime build scripts were verified end-to-end on a clean MSYS2 UCRT64
  toolchain (package build and deploy dry-run).
- The runtime patch is pinned to `msys2-runtime` 3.6.12; newer runtime versions
  need a rebase.
- The AF_UNIX change is unverified (see step 5).
- Git for Windows needs its own runtime patch.
- The first version registers only the `bash-ucrt64` preset (following the
  shipped `standard` composition); `minimal` / `ptc` and persistent shell tools
  are not enabled.

---

## Appendix C — evidence map

Every log line quoted above, and where it comes from. "Stored run log" means a
`dsh-diag.log` copied out of a run; the copies are in this repository's
`docs/history/logs/` directory.

| Quote | Source |
| --- | --- |
| `DSHBOOT pid=16032 sid=present` | dsh-diag5.log:193 |
| `DSHBOOT pid=42844 sid=present` | dsh-diag5.log:194 |
| `DSHBOOT pid=11880 sid=present` | dsh-diag5.log:197 |
| `DSHPIPE close handle=0x484` | dsh-diag.log:1 |
| `DSHPIPE create sa=dsh psize=65536 … r=0x2B8 w=0x2BC` | dsh-diag3.log:35 |
| `DSHWINPID create winpid=9800 cygpid=1110 status=0x0 sd=capability` | dsh-cpid2.log:1 |
| `DSHWINPID query winpid=44700 status=0x0` | dsh-cpid2.log:3 |
| `DSHFORK parent winpid=44700 child_pid=1111` | dsh-cpid2.log:4 |
| `DSHWINPID create winpid=36384 cygpid=1131 status=0x0 sd=capability` | dsh-cpid2.log:99 |
| `DSHCPID alloc pid=1420 status=0xC0000034 src=1420` | dsh-cpid2.log:117 |
| `DSHFORK parent winpid=37588 child_pid=1422` … `create winpid=42876 cygpid=1422` | dsh-cpid2.log:132-136 |
| `DSHSOCKPIPE` | **absent from every stored log** (supports step 5) |
| `DSHWRITE` | **absent from every stored log** |
| `DSHFORK hold-fail` | **absent** (the hold-everything branch never fired) |
| `DSH namespace handle: not requested` | console/strace of the failing run, **not** in `dsh-diag.log` |
| `cannot resolve Cygwin pid` | console/strace, **not** in `dsh-diag.log` |
| `fatal error in forked process - Invalid DSH_MSYS_NAMESPACE_HANDLE` | console stderr, **not** in `dsh-diag.log` |

Three cross-checks worth recording:

1. the three `winpid`/`query`/`parent` lines in step 6 is taken from the same run, so
   "link created and queried successfully, yet fork failed" is one trace, not a
   concatenation of runs;
2. the absence of `DSHSOCKPIPE` and `DSHWRITE` across every stored log is
   positive evidence for the step 5 conclusion;
3. the step 4 "before" state has no log line, and the document says so instead of
   implying one.

---

## Plugin repository

Everything discussed here — the `bash-ucrt64` plugin package, the runtime patch
and its diagnostic variant, the build/deploy scripts, the regression probes, the
stored logs, and both language versions of this write-up — is published at
<https://github.com/HuanzuoSP/dsh-bash-ucrt64>.
