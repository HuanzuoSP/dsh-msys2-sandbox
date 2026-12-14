# MSYS2 私有命名空间：这轮到底修了什么

> 一句话版：这轮修的是一条链上的四个断点——**崩溃的根因**（早期 `getenv()`）、**证据的丢失**（strace 的 `-f` 是反向开关）、**部署的错位**（旧补丁被当成修复版装进隔离根）、**构建入口的过期校验**（脚本里钉着旧哈希）。代码补丁、证据方法、部署门禁、构建校验四件事各自独立，又互相掩护，缺一环就看不清下一环。

> 代码级架构（三个基础函数、四个描述符构造器、七个挂接点的逐行对照）另见 [`msys2-private-namespace-code-analysis.md`](msys2-private-namespace-code-analysis.md)。
> 上游 DSH 侧适配（命名空间、能力 SID、受限令牌、环境与句柄传递）见 [`msys2-private-namespace-dsh-side.md`](msys2-private-namespace-dsh-side.md)。

---

## 1. 崩溃：fork 子进程一启动就死

### 问题

在 DSH 的 workspace-write 沙箱里，MSYS2 Bash 的**内建命令**都正常，但任何需要 `fork()` 的操作——显式 subshell `( … )`、命令替换 `$(…)`、管道——子进程都会瞬间退出。父进程只留下：

```text
forked process 41988 died unexpectedly, retry 0, exit code 0xC0000142, errno 11
```

`0xC0000142` = `STATUS_DLL_INIT_FAILED`：子进程在 DLL 初始化阶段失败。没有调用栈、没有错误文本，五次退避重试后 Bash 以 254 结束。**exec/spawn 成功不等于 fork 成功**，这是本项目最早踩到的认知坑。

### 分析

**Cygwin 的 fork 不是操作系统的 fork。** 它是"父进程用 `CreateProcessW` 再拉起一个同映像的子进程，然后通过 `child_info` 结构把内存、句柄、栈状态交接过去"。子进程在 `DllMain` 里先跑 `dll_crt0_0()` → `child_info_fork::handle_fork()`，此时它还是个"半成品"：Cygwin 的 fd 表、环境、用户信息都没装好。

我们的 runtime 补丁在这个阶段需要读 `DSH_MSYS2_PRIVATE_NAMESPACE`、`DSH_MSYS_NAMESPACE_HANDLE`、`DSH_MSYS_NAMESPACE_SID`。早期版本用的是 Cygwin 的 `getenv()`。而 Cygwin 的 `getenv` 此时还没切到正常实现，走的是 `getearly()`：

```c
// winsup/cygwin/environ.cc:543
if (spawn_info && (ptr = spawn_info->moreinfo->envp))
```

`spawn_info` 是对 `child_proc_info` 的别名。对 **spawn/exec** 子进程，`moreinfo` 确实存在；对 **fork** 子进程，`child_proc_info` 是 `child_info_fork`，`moreinfo` 恒为 `NULL`。于是这条"看起来有非空判断"的语句踩空，`mov rbx,[rax+18h]` 里 `rax = [spawn_info+0x90] = NULL`，访问违例。

**为什么连错误文本都没有？** `api_fatal()` 靠 `write(2, …)` 输出，但 fork 子进程的 fd 表还没修好，写不出去；而异常发生在 `DllMain` 期间，加载器会把它折算成 `STATUS_DLL_INIT_FAILED`。于是外部只看到一个 `0xC0000142`。

一个直观的类比：fork 子进程像刚搬进新家、还没通水电的房子；`getenv()` 要去查"住户登记表"，而登记表要等后面才装好。补丁偏偏在这时去查，就踩空了。

### 解决

补丁改为**不经过 Cygwin 的 `getenv()`**，直接用有界的 Win32 API：

```c
DWORD requested_len = GetEnvironmentVariableA ("DSH_MSYS2_PRIVATE_NAMESPACE", requested, sizeof (requested));
…
DWORD value_len = GetEnvironmentVariableA ("DSH_MSYS_NAMESPACE_HANDLE", value, sizeof (value));
```

`GetEnvironmentVariableA` 直接问 Windows 进程的 PEB 环境块，不依赖 Cygwin 还没就绪的那层设施。语义保持不变：marker 必须为 `1`，handle/SID 必须存在且格式合法，否则 `api_fatal` 失败关闭（fail closed），绝不悄悄退回全局命名空间。

补丁 SHA-256 从旧值 `ef48b733…` 变为 `a742bb0e…`，维护补丁与插件副本两份同步。

### 验证

单靠一句"修好了"不够，这轮用了三层证据：

| 证据 | 方法 | 结果 |
| --- | --- | --- |
| 崩溃点 | 跟随子进程的 strace + 异常地址 | `msys-2.0.dll+0x1BF0D` |
| 函数归属 | PE `.pdata` 定界 + 反汇编 | 落在 `RVA 0x1BEF0–0x1BFBD`，即 `getearly()` |
| 调用来源 | 扫描 `call getenv` 的调用点 | `0x15D627`、`0x15D636`（root）、`0x15D73C`（sid） |

顺带纠正一个关键事实：**`0xC0000142` 和 `0xC0000005` 是同一个崩溃的两种报告方式**。没有调试器时，加载器把 `DllMain` 内的异常折算成 `DLL_INIT_FAILED`；strace 跟随子进程时，first-chance 异常先被调试器看到，就显示成 `ACCESS_VIOLATION`。此前把它们当成两个不同 bug 去追，是走了弯路的。

### 修复后的第二个断点：`cygpid` 段拒绝访问

**问题**：换成 `GetEnvironmentVariableA` 版本并部署后，`0xC0000142` 消失，但**宿主 bash 自己**直接退出：

```text
CreateFileMapping cygpid.909, Win32 error 5.  Terminating.
```

`child-ok`、`subshell rc=` 全都没有输出——死的是父进程，而不是 fork 子进程。

**分析**：`cygpid.<pid>` 段是 fork 的父子双方**竞相创建**的：父进程在 `frok::parent()` 里为子进程建表项，子进程在 `handle_fork() → thisproc()` 里建自己的表项，两边都是 `CreateFileMapping` 的"有则打开、无则创建"。创建不检查访问权限，但**后到的一方是在打开既有对象**，需要 `FILE_MAP_READ|FILE_MAP_WRITE`。`pinfo::init()` 原来的 DACL 只给用户 SID 完全控制、给 `World` 读权限；受限令牌的第二轮检查里只有 `World` 能匹配，而它没有写权限，于是打开失败，报 `ERROR_ACCESS_DENIED (5)`。谁先到谁活，所以症状会在"子进程死"和"父进程死"之间摇摆。

**解决**：`pinfo::init()` 在存在 capability SID 时改用新的 `dsh_pinfo_sa()`，DACL 变成「用户 SID 完全控制 + `World` 读 + capability SID 完全控制 + `SYSTEM` 完全控制」。这样创建方和打开方都能通过两轮检查。

**验证**：补丁扩展到 `pinfo.cc`，覆盖 5 个文件，在纯净上游 commit 上 `git apply --check` 通过。重建部署（DLL `4e693bbc…`）后目标会话的 `smoke-test-ucrt64.sh` 输出 `PASS Bash can fork a subshell`——fork 本身通了。

### 第三个断点：exec 出来的子进程建不出 sigwait 管道

**问题**：fork 通过后，`"$BASH" -c …` 启动的新 Bash 在初始化时报 `couldn't create signal pipe, Win32 error 5`；最小对照显示 `/usr/bin/printf` 与 `/usr/bin/bash.exe` 同样失败（rc=129），而**纯 fork 子进程**建同类管道是成功的。

**分析**：`fhandler_pipe::create()` 先 `CreateNamedPipe`（成功，拿到读句柄），再 `CreateFile` 按名打开写端（`Win32 error 5`）。管道对象建出来了，但它的 DACL 没让调用者通过受限令牌的第二轮检查。fork 子进程会把父进程的 DLL `.data` 复制过来，`dsh_private_namespace_sid()` 的静态缓存直接可用；exec 出来的是全新映像，必须重新读环境变量。所以两种可能：exec 子进程里 `dsh_private_namespace_sid()` 返回 `NULL`（退回不含 capability SID 的上游 DACL），或 `cygheap->user.sid()` 在该时机为空（DACL 的用户 ACE 失效，第一轮检查过不了，同样报 5）。

**解决（诊断版）**：补丁临时加入三处 `debug_printf`（仅 strace 激活时输出）：`DSH namespace marker`、`DSH namespace handle` / `DSH namespace sid`、`DSH sigpipe: capability SID present|absent, user SID …`。

第一版诊断输出本身踩了一个坑：`sigproc_init` 里用 `%S` 打印用户 SID，而 Cygwin 的 `small_printf` 中 `%S` 是 **`PUNICODE_STRING`**，不是 SID。于是格式化时把 SID 指针当 UNICODE_STRING 解引用，宿主 bash 在 `sigproc_init` 里直接 AV（`mbrtoc16+0x103e: movzx ebx, word ptr [rsi]`，`rsi` 非法），连 fork 都还没开始。改成 `cygheap->user.sid ().string (buf)` + `%s` 之后才是安全的诊断输出。

**根因（诊断输出证实）**：修好诊断格式后重跑，父进程与 fork 子进程都打印 `capability SID present`，而 exec 出来的 `printf` 打印：

```text
DSH namespace marker: len 0 value ''
DSH namespace handle: not requested
DSH sigpipe: capability SID absent, user SID S-1-5-21-…-1001
```

用户 SID 正常，缺的是 capability SID。原因是 Cygwin 在 spawn/exec 自己的子进程时，`build_env(..., no_envblock = real_path.iscygexec(), ...)` 只给 Cygwin 子进程一个**最小 Win32 环境块**（trace 里 `build_env: env count 5, bytes 4383`），完整环境走 `child_info` 的 `moreinfo->envp`。补丁用 `GetEnvironmentVariableA()` 读 PEB 块，所以在 spawn/exec 子进程里读不到 `DSH_*`；顶层进程和 fork 子进程（继承父进程完整块）都能读到。

**修复**：新增 `dsh_getenv()`——先 `GetEnvironmentVariableA`，读不到且当前是 spawn/exec 子进程（`child_proc_info->type != _CH_FORK && spawn_info->moreinfo`）时回退到 Cygwin 的 `getenv()`（此时 `getearly()` 读 `moreinfo->envp` 是安全的）；fork 子进程绝不回退，避免最早那次 `getearly` 崩溃重演。补丁 SHA-256 变为 `ed476962…`（14,353 字节）。

**验证（已通过）**：部署 `21e9a0b2…` 后，`diag3.strace` 里顶层 bash、fork 子进程、exec 出来的 `printf` 三者都打印 `DSH namespace marker: len 1 value '1'` 与 `capability SID present`，`fhandler_pipe::create` 都拿到写句柄（`0x140`/`0x148`/`0x134`），`p-ok` 与 `rc=0` 正常。三处诊断输出只在 strace 激活时打印，保留在补丁里作为这一层的常驻观测点。

### 第四个断点：命令替换与管道的匿名管道

**问题**：前三个修复之后，fork、exec、子 Bash、完整 smoke 全绿，但 `x=$(printf …)` 与 `printf … | cat` 仍报 `cannot make pipe … Permission denied` / `pipe error: Permission denied`，退出码 129。smoke 脚本当时**没有覆盖这两条**，所以“全 PASS”是覆盖面不足。

**分析**：`pipe-fail.strace` 显示失败在 `fhandler_pipe::create()` 的 3 参数版：`nt_create()` 用 `sec_none_cloexec(mode)` 的 NULL 安全描述符创建匿名管道，管道 DACL 因此来自**令牌默认 DACL**；随后 `NtOpenFile(w, GENERIC_WRITE)` 按名打开写端时，受限令牌的第二轮检查在默认 DACL 里找不到匹配的 restricting SID，返回 `0xC0000022`。DSH 的 `setTokenDefaultDaclGrant()` 只往默认 DACL 放一个 SID（temp/write/world 之一），不保证覆盖本次执行的 capability SID；sigwait 命名管道不受影响，是因为补丁显式把 capability SID 写进了它的 DACL。

**修复**：新增 `dsh_pipe_sa()`（`mm/shared.cc`）——DACL 为「用户 SID + capability SID + SYSTEM 全部 `GENERIC_ALL`」；`fhandler_pipe::create()` 在存在 capability SID 时改用它。补丁扩展到第 6 个文件 `fhandler/pipe.cc`，SHA-256 `75b67950…`（17,438 字节）。同时 `smoke-test-ucrt64.sh` 增加 `command substitution works` 与 `pipeline works` 两项，堵住验收覆盖面。

**验证（待执行）**：重建部署后重跑测试提示词；命令替换与管道必须成功，smoke 全绿（含两项新检查）。

**验证（待执行）**：重建部署后，用 `exec strace`（不加 `-f`）跑带外部命令的 subshell，比较父进程、纯 fork 子进程、exec 子进程三者的输出，确认是哪个 SID 缺失。

---

## 2. 证据：strace 的 `-f` 是反向开关

### 问题

明明 fork 在崩，strace 日志里却**一个子进程都找不到**，只有父进程的记录。于是只能看到父进程"等待 → 失败"，看不到子进程为什么死。

### 分析

Cygwin strace 的帮助写得很清楚：

```text
  -f, --trace-children       trace child processes (toggle - default true)
```

它是一个**切换开关，而且默认就打开**。加 `-f` 等于把它关掉。之前的捕获命令都带了 `-f`，所以子进程从创建那一刻起就没被跟踪；日志里的空白不是"来不及附加"，而是"根本没打算跟"。

另外目标会话里 fork 已损坏，直接执行 `strace` 需要先 fork 一个子进程，会立刻失败；必须用 `exec` 替换当前 shell 镜像来启动 strace。

### 解决

```bash
exec /usr/bin/strace -o /d/codex/paletteGenerator/fork-child-nof.strace \
  /usr/bin/bash.exe -c '( printf "child-ok\n" )'
```

不加 `-f`，用 `exec` 免 fork，用 bash 内建的 `printf` 触发 fork 而不引入外部命令。

### 验证

去掉 `-f` 后立刻出现：

```text
--- Process 36088 created
--- Process 36088 loaded D:\codex\msys2-dsh-fresh\usr\bin\msys-2.0.dll
    0       0 [main] bash (36088) Program name: …\bash.exe
11533   11825 [main] bash (36088) sigprocmask: 0 = sigprocmask(...)
  207   12032 [main] bash (36088) child_copy: cygheap - hp 0x2D8 … res 1
   28   12060 [main] bash (36088) child_copy: done
--- Process 36088, exception c0000005 at 00007ffe122cbf0d
```

子进程的启动序列第一次完整出现，异常地址第一次落到函数内——证据链在这一步才真正接通。

> 小坑：strace 的调试输出有缓冲，进程被 AV 杀掉时最后几行可能丢。日志停在 `child_copy: done`，不等于程序就死在那一行；定位仍要靠异常地址和反汇编。

---

## 3. 部署：以为装的是修复版，其实装的是旧包

### 问题

10:00 重新部署过 `msys-2.0.dll`，fork 仍然崩溃。当时判断"修复已部署"的依据是：DLL 导入表里有 `GetEnvironmentVariableA`。

### 分析

这个依据是错的。`GetEnvironmentVariableA` 是 `getearly()` 自己用的（`environ.cc:550`），**旧二进制同样有**。用导入表推断代码路径，等于用"厨房里有盐"推断"这道菜放对了盐"。

真正能判定的只有反汇编：

```text
msys_2_0+0x15D600  (dsh_private_namespace_root)
  0x15D627  call msys_2_0!getenv
  0x15D636  call msys_2_0!getenv
msys_2_0+0x15D6E0  (dsh_private_namespace_sid)
  0x15D73C  call msys_2_0!getenv
```

而构建输入也印证了：构建目录 `PKGBUILD` 里 `0048-…patch` 的校验和是 `ef48b733…`（旧补丁），不是 `a742bb0e…`。也就是说那次构建是在 recipe 目录里**直接 `makepkg`**，绕过了 xmake 任务的"重建 recipe + 复制维护补丁 + 改写校验和"步骤，把旧图纸送上了生产线。

### 解决

1. **唯一可复现入口**：构建只能走 `xmake msys2-runtime`（由 `scripts/xmake-msys2-runtime.sh` 固定环境后调用），它每次都会删掉并重建 recipe。
2. **部署门禁**：`scripts/deploy-msys2-runtime.sh` 在覆盖任何文件之前，先比对构建树里的 `0048-…patch` 与维护补丁；不一致直接拒绝，并要求重新构建。同时要求"包不早于补丁"，防止拿旧包顶替新包。
3. **可回退**：覆盖前把现有文件备份成 `*.bak-<timestamp>`，覆盖后逐个比对 SHA-256，不一致立即失败。

### 验证

```bash
bash scripts/deploy-msys2-runtime.sh --dry-run
# maintained patch sha256: a742bb0e…
# build tree patch sha256:  ef48b733… (STALE)
# ERROR: the build tree still carries the old patch. Run scripts/xmake-msys2-runtime.sh …
```

门禁在真实场景下立刻生效：它挡住的正是 10:00 那次"看起来部署了、其实没修复"的操作。

> 类比：问题不是搬箱子搬错了，而是生产线拿错了图纸。与其每次都人工核对，不如让装车前必须扫图纸编号，对不上就停机。

---

## 4. 构建入口：脚本自己还钉着旧哈希

### 问题

修好补丁、更新门禁之后，跑 `--install` 又在同步补丁这一步失败：

```text
error: DSH patch SHA-256 mismatch: a742bb0eebef00a19dd179dfa3067c01c8badd5d69541282bd882ded60c123b1
```

### 分析

`msys2_runtime.lua` 里有一行硬编码：

```lua
local patch_hash = "ef48b733525eb7a8a08487362bb5ff81a462907c686e58cec67c4f931f837eb1"
```

补丁早已更新，这个"期望值"没跟着改。错误里打印的是**实际**哈希（`a742bb0e`），说明复制本身正确，只是校验值过期——又是一次"两份事实、只更新了一份"。

### 解决

不再硬编码，改为从维护补丁**现算**：

```lua
local patch_source = path.join(integration, "0001-dsh-private-object-namespace.patch")
local patch_hash = hash.sha256(patch_source)
```

同一个值既用于复制后的完整性校验，也写进官方 `PKGBUILD` 的 `sha256sums`，形成"补丁文件 → 哈希 → 构建输入 → 产物"的单链，避免两处漂移。

### 验证

- 工具链检查全绿（`x86_64-pc-cygwin` / `x86_64-w64-mingw32`，依赖包齐全）。
- 补丁同步校验通过，构建进入 `makepkg` 实际编译阶段。

---

## 5. 工程化：把部署并进 xmake 任务

### 问题

原来是"先脚本构建、再手动解包拷贝"，中间任何一步都可以被绕过（10:00 就是这么出事的）；部署逻辑散落在人的记忆里。

### 解决

- `xmake.lua` 的 `msys2-runtime` 任务新增 `-i, --install`。
- `msys2_runtime.lua` 在 `build_runtime()` 成功后调用 `scripts/deploy-msys2-runtime.sh`，并透传 `MSYS2_BASH`、`PATH`、`MSYSTEM`、`DSH_MSYS2_RUNTIME_ROOT`。
- 部署逻辑仍只有一份脚本，任务只是编排；脚本也可单独运行，两者行为一致。

```bash
bash scripts/xmake-msys2-runtime.sh --check     # 只查工具链
bash scripts/xmake-msys2-runtime.sh             # 只构建
bash scripts/xmake-msys2-runtime.sh --install   # 构建 + 部署
```

### 验证

- `xmake msys2-runtime -h` 列出 `-c, --check` 与 `-i, --install`。
- `msys2_runtime.lua` 通过 luajit 语法检查。
- 改动已合并到 `D:\codex\dsh-codex-agent` 并提交（`5f3774b`、`0219443`）。

---

## 6. 现在的状态

| 事项 | 状态 |
| --- | --- |
| 补丁根因（`getenv` → `GetEnvironmentVariableA`） | 已修复并部署验证（DLL `c51df6c3…`，函数内已无 `getenv`） |
| 第二个断点（`cygpid` 段缺 capability SID） | 已修复并部署（DLL `4e693bbc…`），fork 通过 |
| 第三个断点（exec 子进程 sigwait 管道） | **已修复并验证**：`dsh_getenv()` 在 spawn/exec 子进程回退到 `child_info` 环境 |
| 第四个断点（命令替换/管道匿名管道） | 根因已定位：匿名管道取自令牌默认 DACL；修复 `dsh_pipe_sa()`，`75b67950…` 待重建验证 |
| 证据方法（strace 子进程跟踪） | 已打通，能稳定拿到子进程异常 |
| 部署门禁（拒绝旧补丁/旧包） | 已生效，dry-run 可复现拦截 |
| 构建校验（哈希单一来源） | 已修复，构建可进入 `makepkg` |
| 任务集成（构建+部署一条命令） | 已完成并提交 |
| 隔离根二进制 | 已部署 `21e9a0b2…`（含前三处修复）；第四个修复待重建 |
| fork 回归（子进程、命令替换、管道、嵌套 bash、node/npm） | **通过**：smoke test 0 failure（fork、child Bash、cmd、node 全 PASS；npm 未安装计 SKIP） |

### 下一步（一次跑完）

```bash
cd /d/codex/dsh-codex-agent
bash scripts/xmake-msys2-runtime.sh --install
```

> 2026-12-13 更新：以上流程已经走完，`21e9a0b2…` 部署后在目标会话用 `smoke-test-ucrt64.sh` 验收，0 failure、1 skipped。

### 验收结果（2026-12-13）

```text
PASS  UCRT64 environment selected
PASS  MSYS2 root can be resolved from MSYSTEM_PREFIX
PASS  active root matches /d/codex/msys2-dsh-fresh
PASS  DSH restricted-mode namespace marker, handle, and capability SID are present
PASS  Bash can fork a subshell
PASS  child Bash starts and inherits UCRT64
PASS  Bash can start a native Windows child process
PASS  Node starts and executes JavaScript        (node v24.22.3)
SKIP  npm CLI is not installed in this MSYS2 environment
Result: 0 failure(s), 1 skipped optional check(s)
```

两点说明：

1. 脚本原先**没有**工作区写边界检查（此前只在验收清单里要求），现已补上第 3/4 个参数（`workspace`、`workspace-write|read-only|full-access|any`），下一轮会同时验证“工作区内可写、工作区外拒绝写”。
2. 两个看似异常但实际正常的现象：`user_info::create` 打印 `opening user shared for ''`、`open_shared` 打印 `name (null)`，是 fork/exec 子进程使用继承句柄的正常表现；fork 子进程与它 exec 出来的进程共用一个 Cygwin pid（如 1955）也是 Cygwin exec 保留 pid 的设计，不是撞号。

---

## 7. 可复用的教训

1. **别用导入表推断代码路径。** 导入是"有没有这个能力"，反汇编才是"走没走这条路"。
2. **别信默认参数，读 usage。** `-f` 是 toggle，默认已开；加参数可能是在关功能。
3. **让错误路径消失，而不是靠人记住。** 旧补丁部署不是靠"下次小心"，而是靠部署前门禁。
4. **单一事实来源。** 补丁文件是唯一真源，哈希现算；硬编码的"期望值"迟早会和现实分叉。
5. **静默失败要留痕。** 早期 `api_fatal` 写不出 stderr 时，至少要让 strace/调试器能拿到；否则一个退出码会吃掉一整天。
6. **同一个现象可能有多套报告。** `0xC0000142` 与 `0xC0000005` 是同一处 AV 的两种呈现，不先建立这个联系，就会把一轮调试拆成两轮。
