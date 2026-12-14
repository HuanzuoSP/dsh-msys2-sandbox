# 从代码看架构：DSH × MSYS2 私有对象命名空间补丁

> 结论先行：这份补丁不扩大任何进程权限，只做两件事——
> **① 把共享对象目录建在 DSH 传进来的私有命名空间里；② 给"会被再次打开"的内核对象补上本次执行随机生成的 capability SID。**
> 前者解决"对象建不出来"，后者解决"对象建得出来但打不开"。

当前补丁：6 个文件、11 个 hunk、+295/−19 行、17,438 字节，SHA-256 `75b67950…`。

> 上游（DSH 插件与沙箱）如何生成这些输入，见 [`msys2-private-namespace-dsh-side.md`](msys2-private-namespace-dsh-side.md)；过程记录见 [`msys2-private-namespace-fixes.md`](msys2-private-namespace-fixes.md)。

---

## 1. 代码地图

| 文件 | hunk | 代码 | 角色 |
| --- | --- | --- | --- |
| `mm/shared.cc` | 5 | 3 个基础函数 + 4 个描述符构造器 + 2 个目录创建 + 1 个用户共享 | 补丁主体 |
| `local_includes/security.h` | 1 | 3 个 `extern` 声明 | 接口 |
| `sigproc.cc` | 1 | sigwait 管道 SA | 挂接点 4 |
| `fork.cc` | 2 | `#include` + fork tracker 管道 SA | 挂接点 5 |
| `pinfo.cc` | 1 | `cygpid.<pid>` 段 SA | 挂接点 6 |
| `fhandler/pipe.cc` | 1 | 匿名管道 SA | 挂接点 7 |

一条经验：**主体逻辑集中在一个文件，其它文件每个只改一处**。这样补丁容易审阅，也容易在升级上游时重放——挂接点越少、越靠近对象创建处，越不容易被上游重构冲掉。

---

## 2. 三个基础函数：先解决"我是谁、钥匙在哪"

### 2.1 `dsh_getenv()`：同一份环境的三个副本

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

**设计点：** Windows 上"环境"至少有三个副本——进程 PEB 环境块、Cygwin 的 `environ`、`child_info` 里随 spawn/exec 传的数组。三类进程看到的副本不同：

| 进程类型 | PEB 环境块 | 完整环境在哪 | 读取策略 |
| --- | --- | --- | --- |
| 顶层进程 | DSH 建的完整块 | PEB | `GetEnvironmentVariableA` |
| fork 子进程 | 继承父进程完整块 | PEB（+cygheap 拷贝） | `GetEnvironmentVariableA` |
| spawn/exec 子进程 | **只有 5 个特殊变量** | `child_info->moreinfo->envp` | 回退 `getenv()` |

**为什么不干脆都用 `getenv()`：** fork 子进程早期 `getenv` 会走 `getearly()`，而它假设 `spawn_info->moreinfo` 非空；`child_info_fork` 没有 `moreinfo`，直接空指针。这就是第一个断点。

**为什么回退要加 `type != _CH_FORK` 守卫：** 类型判断是唯一能在不解引用 `moreinfo` 的前提下确认安全的方式。

### 2.2 `dsh_private_namespace_root()`：opt-in、解析、失败关闭

```c
if (marker && !strcmp (marker, "1"))
  {
    const char *text = dsh_getenv ("DSH_MSYS_NAMESPACE_HANDLE", value, sizeof (value));
    if (!text || !*text)
      api_fatal ("… requested without a namespace handle");
    unsigned long long raw = strtoull (text, &end, 0);
    if (errno || end == text || *end || raw == 0 || raw > UINTPTR_MAX)
      api_fatal ("Invalid DSH_MSYS_NAMESPACE_HANDLE");
    dsh_namespace_root = (HANDLE) (uintptr_t) raw;
  }
```

**三个设计决策：**

1. **marker 是唯一的 opt-in 依据。** 只给 handle 不生效——否则一个残留句柄就能把普通 shell 拐进私有命名空间。
2. **失败关闭（fail closed）。** marker 为 `1` 但 handle 缺失/非法时 `api_fatal`，绝不"退回 `\BaseNamedObjects`"。否则会出现"看起来能用、实际未隔离"的假通过。
3. **只缓存一次。** `dsh_namespace_root_checked` 保证每个进程只解析一次；fork 子进程的这份静态缓存由 DLL `.data` 拷贝继承，spawn/exec 子进程则是全新映像、重新读环境——两种生命周期都覆盖。

### 2.3 `dsh_private_namespace_sid()`：能力 SID 的唯一来源

```c
if (!text || (sid = text) == NO_SID)
  api_fatal ("… requested without a capability SID");
```

`cygsid` 自带字符串→SID 的赋值运算符，非法 SID 会得到 `NO_SID`。**所有**描述符构造器都从这里取 SID，保证"一处解析、处处一致"。

---

## 3. 四个描述符构造器：DACL 为什么要写两个 SID

### 3.1 通用骨架

```c
psa->nLength = sizeof (SECURITY_ATTRIBUTES);
psa->lpSecurityDescriptor = psd;
psa->bInheritHandle = inherit;
```

四个构造器（`dsh_shared_dir_sd` / `dsh_pinfo_sa` / `dsh_pipe_sa` / `sec_user(...)`）都遵循同一骨架：`SA + SD + ACL` 布局在一块调用方给的缓冲区里，`bInheritHandle` 由调用方决定。

### 3.2 DACL 内容对比

| 构造器 | 用户 SID | Everyone | capability SID | SYSTEM | 用途 |
| --- | --- | --- | --- | --- | --- |
| `dsh_shared_dir_sd` | — | `CYG_SHARED_DIR_ACCESS` | 同 access | — | 共享目录 / session 目录 |
| `sec_user(user, cap, GENERIC_ALL)` | 全权限 | —（`sec_user_nih` 不带） | 全权限 | 有 | sigwait、fork tracker、per-user shared |
| `dsh_pinfo_sa` | `GENERIC_ALL` | `FILE_MAP_READ` | `GENERIC_ALL` | `GENERIC_ALL` | `cygpid.<pid>` 段 |
| `dsh_pipe_sa` | `GENERIC_ALL` | — | `GENERIC_ALL` | `GENERIC_ALL` | 匿名管道 |

**为什么每个都必须有用户 SID：** 受限令牌的访问检查是两轮——第一轮用普通 SID（用户 SID 满足），第二轮用 restricting SID（capability SID 满足）。只写 capability SID 会让第一轮失败，症状同样是 `0xC0000022`。

**为什么 `dsh_pinfo_sa` 保留 Everyone 读：** 上游 `pinfo::init` 允许同机其他进程只读观察（`ps` 等），补丁只加不减。

**为什么 `dsh_pipe_sa` 不给 Everyone：** 匿名管道是纯进程内通道（两端都继承句柄），没有跨用户只读需求；收窄到"用户 + 能力 + SYSTEM"即可。

### 3.3 一个容易写错的细节：`RtlFirstFreeAce` 返回 BOOLEAN

```c
PVOID ace = NULL;
if (!RtlFirstFreeAce (dacl, &ace))     // 返回 BOOLEAN，不是 NTSTATUS
  api_fatal ("RtlFirstFreeAce for DSH pipe");
dacl->AclSize = (char *) ace - (char *) dacl;
```

上游有多处用 `NT_SUCCESS(RtlFirstFreeAce(...))` 判断，语义上是错的（BOOLEAN 的 `FALSE=0` 会被 `NT_SUCCESS` 判为成功）。补丁里统一用 `!RtlFirstFreeAce(...)`。

---

## 4. 七个挂接点：原始代码 → 补丁代码 → 理由

### 4.1 `get_shared_parent_dir()`：把"大楼"换成"会议室"

```c
/* 原始 */
__small_swprintf (bnoname, L"\\BaseNamedObjects\\%s%s-%S", …);
InitializeObjectAttributes (&attr, &uname, OBJ_OPENIF, NULL, everyone_sd (…));

/* 补丁 */
HANDLE namespace_root = dsh_private_namespace_root ();
if (namespace_root)
  __small_swprintf (bnoname, L"%s%s-%S", …);          // 相对名，不带 \BaseNamedObjects
else
  __small_swprintf (bnoname, L"\\BaseNamedObjects\\%s%s-%S", …);
InitializeObjectAttributes (&attr, &uname, OBJ_OPENIF,
                            namespace_root,             // ← RootDirectory
                            dsh_shared_dir_sd (…));
```

**关键在 `RootDirectory`：** 同一个目录名，`RootDirectory = NULL` 时落在全局 `\BaseNamedObjects`，受限令牌建不出来；`RootDirectory = namespace 根句柄` 时落在私有命名空间，权限由该次执行决定。

### 4.2 `get_session_parent_dir()`：两级目录

```c
if (namespace_root)
  {
    __small_swprintf (bnoname, L"session-%d", psi.SessionId);
    namespace_root = get_shared_parent_dir ();   // 父目录换成共享目录
  }
```

session 目录建在共享目录**之下**，于是整个对象树都留在私有命名空间内。

### 4.3 `user_info::create()`：per-user 共享段

```c
PSECURITY_ATTRIBUTES sa = &sec_none;
PSID namespace_sid = dsh_private_namespace_sid ();
if (namespace_sid)
  sa = sec_user (char_sa_buf, cygheap->user.sid (), namespace_sid, GENERIC_ALL);
user_shared = open_shared (…, SH_USER_SHARED, sa);
```

`sec_none` 是 NULL DACL（不检查）；换成 `sec_user` 后 DACL 变为"用户 + 能力 SID"。**注意这里没有 else 分支改行为**：拿不到 SID 时保持上游 `sec_none`。

### 4.4 `sigproc_init()`：每个进程的 sigwait 命名管道

```c
PSID namespace_sid = dsh_private_namespace_sid ();
PSECURITY_ATTRIBUTES sa = namespace_sid
  ? sec_user_nih (char_sa_buf, cygheap->user.sid (), namespace_sid, GENERIC_ALL)
  : sec_user_nih (char_sa_buf, cygheap->user.sid ());
```

**为什么这里必须改：** `fhandler_pipe::create(..., "sigwait", PIPE_ADD_PID)` 会先 `CreateNamedPipe` 再 `CreateFile` 打开写端；打开是访问检查点。上游 SA 只有用户 SID + 管理员 + SYSTEM，第二轮无匹配 → 拒绝。

### 4.5 `child_info::prefork()`：fork 进程追踪管道

```c
PSID namespace_sid = dsh_private_namespace_sid ();
PSECURITY_ATTRIBUTES sa = namespace_sid
  ? sec_user_nih (char_sa_buf, cygheap->user.sid (), namespace_sid, GENERIC_ALL)
  : &sec_none_nih;
CreatePipe (&rd_proc_pipe, &wr_proc_pipe, sa, 16);
```

这条管道记录 fork 子进程生命周期，父子双方都要持有；写端标记为可继承。

### 4.6 `pinfo::init()`：`cygpid.<pid>` 段的竞态

```c
PSECURITY_ATTRIBUTES sec_attribs = dsh_private_namespace_sid ()
  ? dsh_pinfo_sa (sa_buf, false)
  : sec_user_nih (sa_buf, cygheap->user.sid (), well_known_world_sid, FILE_MAP_READ);
```

**这是最隐蔽的一处：** fork 父进程和子进程都会 `CreateFileMapping("cygpid.<pid>")`（有则打开、无则创建），谁先到谁创建，后到者按名打开且需要写权限。上游 DACL 的 Everyone 只有 `FILE_MAP_READ`，第二轮检查拒绝——症状取决于谁后到，所以在"父进程崩"和"子进程崩"之间摇摆。

### 4.7 `fhandler_pipe::create()`：匿名管道与默认 DACL

```c
char char_sa_buf[1024];
SECURITY_ATTRIBUTES *sa = sec_none_cloexec (mode);
if (dsh_private_namespace_sid ())
  sa = dsh_pipe_sa (char_sa_buf, sa->bInheritHandle);
```

**为什么默认 DACL 靠不住：** `sec_none_cloexec` 返回 NULL SD，管道 DACL 于是取自**令牌默认 DACL**；DSH 的 `setTokenDefaultDaclGrant()` 只保证放入一个 SID（temp/write/world 之一），不保证是本次执行的 capability SID。`nt_create()` 随后用 `NtOpenFile` 按名打开写端 → 第二轮拒绝。改成显式 SA 后，DACL 由补丁完全掌控。

---

## 5. 设计过程中的问题（问题—分析—解决—验证）

### 5.1 断点一：fork 子进程启动即死

- **问题**：fork 子进程 `0xC0000142`（无调试器）或 `0xC0000005`（strace 跟随），无错误文本。
- **分析**：补丁早期用 `getenv()` 读变量；fork 子进程的 `getenv` 走 `getearly()`，`spawn_info->moreinfo` 为 `NULL` → `mov rbx,[rax+18h]` 空指针。fd 表未就绪导致 `api_fatal` 写不出 stderr；加载器又把 `DllMain` 异常折算成 `STATUS_DLL_INIT_FAILED`。
- **解决**：`dsh_getenv()`——PEB 优先，spawn/exec 回退，fork 绝不 `getenv`。
- **验证**：`0x1BF0D` → `.pdata` 定界 `0x1BEF0–0x1BFBD` → 反汇编确认 `getearly()`；修复后该函数内 `call getenv` 数量为 0（`verify-patched-runtime`）。

### 5.2 断点二：父/子竞态打开 `cygpid`

- **问题**：父进程 `CreateFileMapping cygpid.<pid>, Win32 error 5` 后 `api_fatal`。
- **分析**：见 4.6。上游 DACL 的用户 SID 过第一轮，Everyone 只有读、过不了第二轮的写检查；谁后到谁死。
- **解决**：`dsh_pinfo_sa()`，DACL 加 capability SID 全权限。
- **验证**：旧 DLL 里 `cygpid` 相关函数无 capability ACE；在 `4e693bbc…` 构建里，`pinfo::init`（`0x63bd0–0x640d6`）于 `0x63c69` 调用 `dsh_pinfo_sa`（`0x15d8e0–0x15da9b`）。

### 5.3 断点三：exec 子进程建不出 sigwait 管道

- **问题**：`printf`/`bash` 子进程 `couldn't create signal pipe, Win32 error 5`；fork 子进程却正常。
- **分析**：Cygwin 对 spawn/exec 子进程调用 `build_env(..., no_envblock = iscygexec, ...)`，只构建 5 个特殊变量的最小 Win32 块（`build_env: env count 5`），完整环境走 `child_info`。`GetEnvironmentVariableA` 读 PEB → 读不到 `DSH_*` → 拿不到 capability SID → 管道 DACL 退回上游形态。
- **解决**：`dsh_getenv()` 的 spawn/exec 回退（即 2.1 的完整版）。
- **验证**：`diag2.strace` 里 exec 子进程打印 `marker len 0`；修复后 `diag3.strace` 三进程都打印 `marker len 1` 与 `capability SID present`，管道写句柄均创建成功。

### 5.4 断点四：命令替换与管道的匿名管道

- **问题**：`x=$(…)`、`… | cat` 报 `cannot make pipe … Permission denied`。
- **分析**：匿名管道用 NULL SD，DACL 取自令牌默认 DACL；写端 `NtOpenFile` 触发第二轮检查，失败 `0xC0000022`。`pipe-fail.strace` 直接看到 `NtOpenFile` 返回拒绝。
- **解决**：`dsh_pipe_sa()` 显式 DACL。
- **验证**：待重建后跑测试提示词；`smoke-test-ucrt64.sh` 已新增 `command substitution works` 与 `pipeline works` 两项，避免再次"全 PASS 但没覆盖"。

### 5.5 一个"调试代码自己的 bug"

- **问题**：诊断版部署后宿主 bash 在 `sigproc_init` 里直接 AV（`mbrtoc16+0x103e: movzx ebx, word ptr [rsi]`）。
- **分析**：用 `%S` 打印 SID，而 Cygwin `small_printf` 中 `%S` 是 `PUNICODE_STRING`（`smallprint.cc:307`），把 SID 指针当宽字符串解引用。
- **解决**：`cygheap->user.sid ().string (buf)` + `%s`。
- **验证**：重建后同一位置不再崩溃，诊断行正常输出。

**教训：** 诊断代码也是代码，也要按"会不会崩溃"审一遍；否则会把自己误导到错误的故障现场。

---

## 6. 三条可用 grep 检查的代码不变量

```bash
P=dsh-codex-agent/integrations/dsh/msys2-private-namespace/0001-dsh-private-object-namespace.patch

# 1) 所有环境读取都走 dsh_getenv（除 dsh_getenv 自身）
grep -n "GetEnvironmentVariableA" "$P"          # 只应出现在 dsh_getenv 里

# 2) 每个 dsh_* 分支都有回到上游的 else
grep -n "dsh_private_namespace" "$P" | wc -l    # 对照各挂接点的 else 分支

# 3) 所有 DACL 都同时含用户 SID 与 capability SID
grep -n "RtlAddAccessAllowedAce" "$P"
```

---

## 7. 验证链

1. **构建输入**：维护补丁 = recipe 补丁 = `PKGBUILD` 校验和（xmake 任务现算，无硬编码）。
2. **二进制**：`verify-patched-runtime` skill——标记字符串 → `.pdata` 函数 → 调用图（`GetEnvironmentVariableA` / `getenv` 回退 / `dsh_pinfo_sa` / `dsh_pipe_sa`）。
3. **行为**：测试提示词（fork / exec / 命令替换 / 管道 / 写边界）+ 完整 smoke。
4. **失败取证**：`exec strace`（不加 `-f`）→ 子进程块 → `fhandler_pipe::create` / `nt_create` 日志。

---

## 8. 迁移 checklist

- [ ] 分清"文件 ACL"与"命名对象"——前者修不了后者。
- [ ] 列出所有 create-then-open 点，尤其"竞态双方都创建/打开"的对象。
- [ ] 检查 NULL SD 路径：它意味着令牌默认 DACL，而默认 DACL 是别人配的。
- [ ] 用两轮检查模型推 DACL：普通 SID + restricting SID 各要一个 ACE。
- [ ] 能力 SID 只写进对象 DACL，绝不写进令牌身份。
- [ ] 失败关闭，不要静默退回全局命名空间。
- [ ] 每次部署后做静态核验，不要用导入表/时间戳推断代码路径。
