# 受限 MSYS2 中 fork 的父端返回 0

## 问题

在 DSH 受限 UCRT64 会话中，Git 2.56.1 对有提交的本地仓库运行 `git ls-remote r1`。两次分别退出 128 和 141，stderr 均记录 `fatal: packet write with format failed: Permission denied`。测试仓库 HEAD 为 `42df0ef0f8328f07d75ebd24e9afc6c92c7da222`。早先在错误工作目录得到的“找不到 r1”样本已排除。

## 分析

Trace2 在退出 141 的样本中记录了一次 `child_start` 和两次 `git-upload-pack r1` 启动。以下为同一次运行的事件摘录，PID 取自 Trace2 SID 的末段。

| 事件 | MSYS PID 标识 | 结果 |
| --- | --- | --- |
| `ls-remote` 请求启动传输子进程 | `P00000505` | `child_class=transport/file` |
| `upload-pack` 启动并进入协议 v2 | `P00000505` | `signal=13` |
| `upload-pack` 启动并进入协议 v2 | `P00000553` | 报 packet write 错误，退出 128 |

独立 Perl 探针直接调用 `fork()`。旧 DLL 的 SHA-256 为 `4ff0dd30f28559fde918bad54f08ba4fc77c8300b40a007643bcd95c9cd27c05`。父进程根据调用前后的实际 PID 识别自身；新子进程和原父进程都得到了 0。原始输出如下。

```text
child pid=1257 ppid=0 fork=0
parent pid=797 fork=0 wait=0 status=-1
exit=1
```

子进程通过 NT 对象 `winpid.<Windows PID>` 公布自己的 MSYS PID。父进程在第一次 fork 同步完成后，用 `cygwin_pid()` 查询这个链接。旧代码为链接指定仅含 Everyone 的查询权限；受限令牌的第二次访问检查还需要相应的限制 SID。打开或查询失败均可使 `cygwin_pid()` 返回 0。旧的 `frok::parent()` 直接将结果用于 `child.init()`，后续步骤成功时又原样返回给 Git。于是原父进程也可能走进 Git 的子进程执行路径。现场没有记录链接操作的 NTSTATUS，不能从 Git 的 EACCES 反推出具体失败的系统调用。

## 解决

- 创建 `winpid.*` 时复用共享对象安全描述符构造函数，只为本会话的 capability SID 增加 `SYMBOLIC_LINK_QUERY`。普通运行沿用上游描述符。构造函数按 BOOLEAN 检查 `RtlFirstFreeAce` 的结果。
- 在 `frok::parent()` 中，PID 非正时立即走已有的失败清理路径，终止尚在同步点的子进程，向调用者返回 `-1/EAGAIN`。检查位于 `child.init()` 之前。
- 添加 [fork 回归探针](../integrations/dsh/msys2-private-namespace/check-fork-pid.pl)。父端必须拿到正 PID，且该值必须等于实际回收的子进程 PID；子端还检查返回值和 PPID。所有条件满足时退出 0。

## 验证

在固定源码基线上，对仓库维护补丁及叠加本机既有诊断修改的版本分别执行了 `git apply --cached --check`，两者通过。回归探针在受限旧 DLL 上退出 1，见上面的基线日志。

在受限 UCRT64 内执行以下命令可复核父子 PID 和本地传输。Git 命令应在测试仓库 r1 的父目录执行，r1 必须已有 HEAD 提交。

```bash
/usr/bin/perl "$repo/integrations/dsh/msys2-private-namespace/check-fork-pid.pl"
git -C r1 rev-parse --verify HEAD
git ls-remote --exit-code r1 HEAD
```

Git 查询应退出 0，并返回与上一行相同的提交。部署后的运行验证需同时记录被测 DLL 的 SHA-256 和上述两个检查的结果。

## 追加修复：exec → fork 的环境精简（2026-12-13 晚）

d13113d 的 PID 检查把静默的 PID=0 变成了显式 `EAGAIN`，但 fork 仍然失败。诊断构建（`dsh_diag` 直写 `$TMP/dsh-diag.log`）给出了关键对照：

| 启动链 | 结果 |
| --- | --- |
| strace → perl → fork | 子进程读到 marker=1，fork 成功 |
| strace → bash → exec perl → fork | bash 与 exec 后的 perl 都读到 marker=1，**perl 的 fork 子进程读到空值**，父端 `cygwin_pid()` 返回 0 → `EAGAIN` |

根因是环境的两份副本：Cygwin 给 MSYS 子进程只构建精简的 Win32 环境块（`build_env(..., no_envblock=iscygexec, ...)`），完整变量留在 `child_info` 的 `moreinfo->envp`；exec 后的 Perl 能通过 `moreinfo` 读到三元组，但它的 **Win32 块已被精简**。`frok::parent()` 用 `CreateProcessW(..., NULL)` 让子进程继承这份精简块，而 fork 子进程没有 `moreinfo` 可回退，于是 `dsh_getenv()` 取不到命名空间标记，`memory_init()` 把 `shared.5`/`cygpid` 建到了全局目录。

修复：新增 `dsh_export_environment()`（`mm/shared.cc`），在 `frok::parent()` 调用 `CreateProcessW` 之前，把运行时已确认的私有根句柄与 capability SID 重新写回父进程环境；fork 子进程因此继承到完整三元组，在第一次 `memory_init()`、打开 `shared.5` 和登记 PID 之前就能选中私有命名空间。`%p` 已自带 `0x`，写回时不能再加前缀（第一版写成 `"0x%p"` 导致 `Invalid DSH_MSYS_NAMESPACE_HANDLE`）。d13113d 的非正 PID 检查保留。

### 验证（2026-12-13）

| 检查 | 结果 |
| --- | --- |
| `check-fork-pid.pl`（bash → exec perl → fork，无 strace） | `rc=0`，`parent pid=1243 fork=1244 wait=1244 status=0` |
| `git ls-remote r1` | `rc=0`，返回本地 HEAD |
| 本地 `git clone r1 c1` | `clone ok` |

维护补丁同时提供两个变体：

- `0001-dsh-private-object-namespace.patch`：正式版（无诊断，19,962 字节）；
- `0001-dsh-private-object-namespace-dev.patch`：诊断版（含 `dsh_diag`，26,467 字节）。

构建时用 `DSH_RUNTIME_PATCH_VARIANT=dev` 选择诊断版，日志落在 `$TMP/dsh-diag.log`。

### 正式补丁复验（2026-12-13 20:36）

用默认（无诊断）补丁重新构建部署后复跑：

```text
DLL sha256: c4c3a1b3bf197c464130e5b19efc17e9e7eef061324a97279be42c41a039d04b
check-fork-pid.pl  rc=0   child pid=264 ppid=263 fork=0 / parent pid=263 fork=264 wait=264 status=0
git ls-remote r1   ls-ok
git clone r1 c1    clone-ok
```

二进制核验：`DSHBOOT` / `DSHWRITE` / `DSHCPID` 均不存在，`DSH namespace marker` 存在——说明部署的是正式版，且补丁函数已编入。`rm -rf .gf` 偶发 `Device or resource busy` 是残留 git 子进程仍持目录，稍后重试即可，不影响结果。
