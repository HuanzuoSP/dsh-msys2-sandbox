# DSH core provider extension point patch

`0001-dsh-provider-seam.patch` is the **active DSH core patch** for the
Windows ACL sandbox's generic `privateNamespaceProvider` extension point. It
is a runtime companion to the plugin, not plugin source: the plugin architecture
does not require modifying DSH source, but a DSH build that runs confined
`bash-ucrt64` sessions needs this patch applied.

The filename follows the upstream port commit; this document uses
"extension point" for the concept.

## What it changes

The patch touches 16 files (+641/−16) across:

- `packages/sandbox/sandbox-windows-acl/` — provider loading, private namespace
  creation, capability SID, inherited handle/environment plumbing, runner
  option and tests;
- `packages/sandbox/sandbox-local/` — forwards
  `SandboxPolicy.privateNamespaceProvider` to the Windows ACL runner;
- `packages/sandbox/sandbox/` — declares the provider field on the sandbox
  policy;
- `packages/subprocess/win32-process/` — inherits caller-owned handles into the
  restricted child while restoring their inheritance flags.

The MSYS2-specific provider implementation is **not** in this patch; it lives
in this repository at `msys2-namespace.mjs` and is loaded by the runner via
`--private-namespace-provider`.

## Baseline and port status

- Ported from DSH `0.2.3-alpha.4` to `0.3.0-rc.1` (`bb6cdc38`) in commit
  `67501339d4 refactor(sandbox): port the private-namespace provider seam to
  0.3.0-rc.1`.
- The same provider files remain applied in the current `0.3.0-rc.2`
  provider extension point integration tree; the patch matches that tree and can be
  checked before/after application with `git apply --check` /
  `git apply --check --reverse`.
- The port record and its test matrix are in
  [`docs/dsh-core-provider-extension-point-port.md`](../../docs/dsh-core-provider-extension-point-port.md);
  the design is in
  [`docs/dsh-sandbox-private-namespace-provider-rfc.md`](../../docs/dsh-sandbox-private-namespace-provider-rfc.md).

## Apply to a DSH build

From the DSH source checkout whose sandbox core needs provider support:

```bash
git apply <path-to-dsh-bash-ucrt64>/patches/dsh-core/0001-dsh-provider-seam.patch
```

Check first with `git apply --check` if the target is not exactly the
`0.3.0-rc.1` baseline; a DSH upgrade may require rebasing the hunks and rerunning
the sandbox tests. Then rebuild/restart DSH. An unpatched stock official
`0.3.0-rc.2` build does not expose `privateNamespaceProvider`, so confined
`bash-ucrt64` sessions fail there (`couldn't create signal pipe, Win32 error 5`)
even though preset registration and `danger-full-access` work.

The patch does not replace the MSYS2 runtime patch; both are required for
confined execution:

- DSH core patch (this directory) — creates the private object namespace and
  passes its handle/capability SID into the restricted child.
- [`patches/msys2-runtime/`](../msys2-runtime/README.md) — makes the MSYS2
  runtime consume the private namespace for its shared objects and pipes.
