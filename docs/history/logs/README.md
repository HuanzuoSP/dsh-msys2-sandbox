# Diagnostic logs

These are raw `$TMP/dsh-diag.log` files copied out of runs on the verified
machine (DSH 0.2.3-alpha.4, `msys2-runtime-3.6.12-1`). Each DSH call gets a
private `TMP` that is deleted when the call ends, so the files were copied inside
the same command that produced them.

The logs contain process IDs and run-specific markers but no local filesystem
paths. They are kept because the write-up quotes them and because they show the
debugging path, including the runs that ruled hypotheses out.

## Files

| File | Build variant | What it shows |
| --- | --- | --- |
| `dsh-diag.log` | early diagnostics | only `DSHPIPE close`; the create path was not instrumented yet |
| `dsh-diag2.log` | early diagnostics | same shape, second run |
| `dsh-diag3.log` | pipe/SSA diagnostics | `DSHPIPE create sa=dsh …` lines, the proof that anonymous pipes got the capability DACL |
| `dsh-diag4.log` | pipe + socket diagnostics | pipe creates; no socket-pipe lines |
| `dsh-diag5.log` | boot probe | nine `DSHBOOT pid=… sid=present` lines, used to tell "runtime not loaded" from "runtime loaded but failed later" |
| `dsh-fork.log` | winpid probe | first `DSHWINPID` records |
| `dsh-fork2.log` | winpid + fork branches | create/query/parent sequences |
| `dsh-fork3.log` | child-stage probe | `DSHCHILD enter` / `fixups-ok` appear, still failing |
| `dsh-fork4.log` | dofork early exits | no `hold-fail`/`no-parent` lines, which ruled out the lock path |
| `dsh-cpid2.log` | pid allocation probe | `DSHCPID alloc …`, the tail that exposed the `exec → fork` namespace loss |
| `msys2-fork-gdb.log` | gdb session | an earlier attempt at the fork failure |

## Marker meanings

| Marker | Meaning |
| --- | --- |
| `DSHBOOT` | a process loaded the patched runtime, with the capability SID present |
| `DSHPIPE create/close` | anonymous pipe creation, with `sa=dsh` when the capability DACL was used |
| `DSHWINPID create/open-fail/query` | `cygpid` ← `winpid` symlink resolution and its NTSTATUS |
| `DSHFORK spawned/parent/resumed/sync-fail` | which fork stage was reached |
| `DSHCHILD enter/fixups-ok` | the fork child initialized |
| `DSHCPID alloc` | Cygwin PID allocation and the `cygpid` slot probe |

## Reading them

The document `../../dsh-bash-ucrt64-discussion.md` (Appendix C) maps every
quoted line to a file and line number here, and lists the negative evidence:
`DSHSOCKPIPE`, `DSHWRITE` and `DSHFORK hold-fail` do not appear in any of these
files.

The failure being investigated disappears as soon as `strace` slows the process
down, which is why these logs exist at all: they are written from inside the
runtime instead of through `debug_printf`.
