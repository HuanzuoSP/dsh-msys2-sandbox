# MSYS2 runtime patch

`0001-dsh-private-object-namespace.patch` updates MSYS2 runtime 3.6.12 at commit `50c44b7c03c8a3298dc838b8768973e2020b9ed6`. It isolates Cygwin/MSYS shared-object directories under the per-run namespace and adds the random DSH capability SID to the shared-directory, user-shared mapping, signal-pipe, and fork process-tracker pipe DACLs. The current user's SID stays out of the restricted-token allowlist, so filesystem writes remain constrained.

The MSYS2 package recipe fetches and resets its source tree in `prepare()`, so
applying the patch manually to an extracted tree is not enough. Wire it into the
official [MSYS2-packages `msys2-runtime` PKGBUILD](https://github.com/msys2/MSYS2-packages/blob/master/msys2-runtime/PKGBUILD):

```bash
cd /path/to/MSYS2-packages/msys2-runtime
cp /path/to/0001-dsh-private-object-namespace.patch .
```

Then add `0001-dsh-private-object-namespace.patch` to the PKGBUILD `_patches` array and append its SHA-256 (`ef48b733525eb7a8a08487362bb5ff81a462907c686e58cec67c4f931f837eb1`) to `sha256sums`. Run `makepkg -s` from that directory. The upstream recipe's build dependencies include the MSYS GCC and MinGW cross compiler toolchain; `makepkg -s` installs any missing dependencies.

Do not install the resulting package over the user's runtime until the patched shell has passed the restricted-mode smoke checks. An unpatched runtime ignores the DSH environment marker and retains its original global namespace behavior.

When `DSH_MSYS2_PRIVATE_NAMESPACE=1`, the runtime requires a valid hexadecimal `DSH_MSYS_NAMESPACE_HANDLE` and valid `DSH_MSYS_NAMESPACE_SID`; missing or malformed values abort startup rather than falling back to `\\BaseNamedObjects`. The capability SID is added to shared-directory DACLs, the inheritable user-shared mapping DACL, and the Cygwin signal-pipe and fork process-tracker pipe ACLs. The mapping ACL also allows the current user SID; it remains inheritable so fork children can reopen the mapping. Outside DSH mode the original default security descriptor is unchanged. Without the marker, the original global and session object paths remain unchanged.
\nThe cached DSH namespace root handle and its initialized flag are intentionally ordinary fork-copied data, not NO_COPY: the fork child must reuse the parent parsed handle instead of calling getenv during early startup, before spawn_info->moreinfo->envp is safe to read.\n