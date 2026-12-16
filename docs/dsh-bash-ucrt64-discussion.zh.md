# 插件发布：dsh-bash-ucrt64 —— DSH 的 MSYS2 UCRT64 bash agent preset

状态：插件发布（v0.2.0）。`bash-ucrt64` agent preset、独立沙箱化 executor、MSYS2 运行时补丁及构建/部署脚本位于仓库根目录；本文记录其架构、实现与诊断证据。

当前兼容性说明（2026-12-17）：插件架构本身不依赖修改 DSH 源码，preset 注册在官方安装的 DSH 0.3.0-rc.2 上可以成功。该官方构建的沙箱核心缺少私有命名空间 provider 扩展点，因此未打补丁构建上的受限执行失败（只有 `danger-full-access` 可用）。active DSH core 补丁维护在 `patches/dsh-core/0001-dsh-provider-seam.patch`，受限模式需要把它应用到 DSH 构建。

仓库：<https://github.com/HuanzuoSP/dsh-bash-ucrt64> —— 插件包、运行时补丁（正式/诊断两版）、构建脚本、探针、本文以及归档的诊断日志。
范围：Windows 10/11、DSH Desktop、Windows ACL 沙箱（`WRITE_RESTRICTED`）、MSYS2 UCRT64、git 2.56.1。

## 主题

**dsh-bash-ucrt64** 是面向 Windows 的 DSH 插件包，为 DSH 增加 **MSYS2 UCRT64 bash agent preset**。它提供可选择的 `bash-ucrt64` agent preset，由独立的沙箱化 bash executor 执行命令，保留 DSH 的 Windows ACL 文件沙箱，并携带在受限沙箱下运行 MSYS2 工具所需的 patched runtime 工具链。本文发布该插件，并说明其问题、架构与验证过程。

## 概述

- **问题**：MSYS2 UCRT64 bash 能在 DSH 的 Windows ACL 沙箱下启动，但 fork、exec、命令替换、管道和 git 本地传输都会以误导性错误失败（`couldn't create signal pipe`、`packet write with format failed: Permission denied`、`fork: Resource temporarily unavailable`）。
- **原因**：受限令牌的访问检查执行两次，运行时创建的每个 Object Manager 对象都必须携带本次执行的 capability SID；另外 MSYS `exec` 会留下精简的 Win32 环境块，下一次 `fork` 继承它且没有 spawn 信息可回退，子进程于是把对象建到 `\BaseNamedObjects`，父进程解析不到它的 PID。
- **实现方式**：插件注册 `bash-ucrt64` agent preset，其隔离 realm 挂载独立的 MSYS2 bash executor；受限执行使用每次执行的私有对象命名空间与运行时补丁（把 capability SID 写进对象 DACL，并在每次 `CreateProcessW` 前恢复命名空间环境）。
- **定位过程**：共七轮迭代，每轮都有对应的诊断证据，包含一次错误猜测和两次自伤式回归。
- **结果**：fork 探针返回 0、`git ls-remote` 返回 0、本地 `git clone` 成功，写边界仍然生效。
- **同样适用于 Git for Windows**：它自带的 MSYS2 运行时在相同令牌下表现出完全相同的故障（`couldn't create signal pipe`，随后 `fork: Resource temporarily unavailable`）；命名空间 provider 契约与运行时无关，补丁模式可移植到任何 Cygwin 系 `msys-2.0.dll`。
- **获取与使用**：安装仓库根目录的插件包，新建会话选择 `bash-ucrt64` preset，并按 README 完成 patched runtime 的构建/部署步骤。

**怎么读。** 五分钟：概述、2.1、2.3。实现细节：2.2–4 与第 10 节。复现：第 9 节与附录 C。最长的是第 6 节——那是调试日志，不是规格说明。

目录：[0 设备环境](#0-设备环境) · [1 问题](#1-问题) · [2 实现架构](#2-实现架构) ·
[3 沙箱侧](#3-沙箱侧) · [4 运行时侧](#4-运行时侧) · [5 日志框架](#5-日志框架) ·
[6 迭代记录](#6-迭代记录) · [7 结果](#7-结果) · [8 泛化](#8-泛化任何自带的-msys2cygwin-运行时包括-git-for-windows) ·
[9 复现步骤](#9-复现步骤) · [10 设计说明](#10-设计说明) · [附录 C 证据索引](#附录-c--证据索引)

---

## 0. 设备环境

以下诊断证据采集自 DSH 0.2.3-alpha.4；插件发布面向 DSH 0.3.0-rc.2。

### 0.1 宿主机

| 项 | 值 |
| --- | --- |
| 系统 | Windows 10/11 x64 |
| DSH | 0.2.3-alpha.4（DSH Desktop，Electron 44.11.5） |
| Node / pnpm | `v24.22.3` / `11.28.5` |
| 宿主机 git | `2.54.0.windows.1`（Git for Windows；真正参与故障的不是它） |

### 0.2 隔离沙箱环境

| 项 | 值 |
| --- | --- |
| 根目录 | `<isolated-msys2-root>`（自包含的 MSYS2 树，不在宿主机 `PATH` 上） |
| Shell | 该根目录内的 UCRT64 `bash.exe` |
| 运行时 | `msys2-runtime-3.6.12-1`；`msys-2.0.dll` 版本 `3.6.12-50c44b7c03c8a3298dc838b8768973e2020b9ed6` |
| 部署构建 | 正式补丁；sha256 `c4c3a1b3bf197c464130e5b19efc17e9e7eef061324a97279be42c41a039d04b` |
| 内置 git | `git-2.56.1-1`，用 pacman 安装在该根目录内 |
| 包管理策略 | `etc/pacman.conf` 中 `IgnorePkg = msys2-runtime msys2-runtime-devel`；部署补丁 DLL 前保留原始 DLL 备份 |
| 约束方式 | 每条命令：`WRITE_RESTRICTED` 令牌、Low 完整性，restricting 列表 = logon SID + capability SID |
| 对象隔离 | 每次执行一个私有对象命名空间，绝不使用 `\BaseNamedObjects` |
| 生命周期 | 沙箱 runner 创建令牌与命名空间、启动子进程，结束后销毁命名空间 |
| 临时目录 | 每次会话获得私有 `TMP`，调用结束即删除 |
| 测试仓库 | 每次运行创建 `r1`：`git init` + 一个空提交 |

复现需要：带私有命名空间 provider 支持的 DSH 构建（官方 0.3.0-rc.2 不具备）、隔离根内打过补丁的 `msys-2.0.dll`、运行在 `bash-ucrt64` preset 的受限 UCRT64 会话。

---

## 1. 问题

### 1.1 运行环境

- Windows 上的 DSH Desktop，ACL 沙箱：每条命令使用 `WRITE_RESTRICTED` 令牌（deny-only restricting SID 列表、Low 完整性）以及每次执行独立的私有对象命名空间。
- MSYS2 UCRT64 安装到隔离根目录，shell 运行时只有 `msys-2.0.dll`。
- 沙箱必须保持开启；关闭沙箱或把 shell 移到沙箱外都不可接受。

### 1.2 症状

| 操作 | 结果 |
| --- | --- |
| `echo hi` | 正常 |
| `$(command)` | `fatal error in forked process` 或输出静默为空 |
| `a \| b` | 同上 |
| git hook | `couldn't create signal pipe, Win32 error 5` |
| `git ls-remote <本地仓库>` | `packet write with format failed: Permission denied`（128/141） |
| `git clone <本地仓库>` | 同上 |
| `perl -e 'fork()'` 探针 | `fork: Resource temporarily unavailable`（11） |

错误信息具有误导性：有的报在写操作，有的报在 fork，有的报在 DLL 初始化，没有一个直接指向真正的拒绝点。

### 1.3 为什么文件 ACL 修不好

受限令牌下的 Windows 访问检查执行两次：

1. 用令牌的正常 SID（用户、组）检查一次；
2. 用令牌的 **restricting SID 列表**（deny-only）再检查一次。

两次都授予，访问才通过。沙箱的 restricting 列表只保留 logon SID 和每次执行随机生成的 **capability SID**（注意：它不是 Windows 应用能力 SID `S-1-15-3-…`，而是用户自身账户 authority 内的随机 SID，仅作为 restricting SID 与对象 DACL 的授权主体使用）。

Cygwin 创建的是 Object Manager 对象（section、命名管道、符号链接、AF_UNIX socketpair）。这类对象用 `NULL` 安全属性创建时，DACL 来自令牌的**默认 DACL**——只有用户 SID，没有 capability SID，于是第二轮检查失败，即使工作区里每个文件 ACL 都正确。

由此得到两条贯穿全案的设计约束：

- 运行时创建的每个对象 DACL 都必须包含 capability SID；
- 运行时必须在创建任何对象**之前**就拿到 SID 和命名空间根，包括从不执行 `main()` 的 fork 子进程。

---

## 2. 实现架构

### 2.1 组成与职责

```mermaid
flowchart LR
  subgraph HOST["宿主机 · 沙箱 runner（独立进程）"]
    P["沙箱策略<br/>privateNamespaceProvider"]
    R["Runner<br/>--private-namespace-provider"]
    N["CreatePrivateNamespaceW<br/>provider SDDL"]
    T["WRITE_RESTRICTED 令牌<br/>restricting：logon SID + capability SID"]
  end
  subgraph CHILD["受限子进程 · bash + msys2-runtime"]
    E["环境<br/>DSH_MSYS2_PRIVATE_NAMESPACE=1<br/>DSH_MSYS_NAMESPACE_HANDLE<br/>DSH_MSYS_NAMESPACE_SID"]
    M["补丁后的 msys-2.0.dll<br/>DACL 同步 + fork 前导出"]
  end
  P --> R --> N --> T --> E --> M
  M -->|"用 capability SID 创建<br/>section、管道、符号链接"| K["Object Manager<br/>私有命名空间"]
```

两侧缺一不可：

- 宿主进程里的插件既不能给 restricting 列表追加 SID（令牌已生成），也不能替子进程创建命名空间，更无法在子进程启动后修补环境；
- 只有运行时补丁也不行：它没有一个可信的 SID 与命名空间根来源，而绝不应从不可信环境里接受这两个值。

### 2.2 生命周期

1. 插件的 bash executor 在每次调用的 sandbox policy 中携带 `privateNamespaceProvider: "<模块 specifier>"`；
2. runner 导入 provider，校验 `contractVersion === 1`，调用 `describe({ logonSid, userSidText })`；
3. 核心转换 capability SID、用 provider 的 SDDL 创建私有命名空间、把根句柄复制为可继承、展开环境里的 `{handle}`；
4. 子进程（bash）带着该环境启动；`exec` 把变量保留在 spawn 信息中，`fork` 继承 Win32 环境块；
5. 运行时创建的每个对象都拿到包含 capability SID 的 DACL；
6. 退出时 runner 销毁命名空间并只关闭一次句柄。

同一流程的时序图：

```mermaid
sequenceDiagram
  autonumber
  participant R as 沙箱 runner
  participant P as Provider 模块
  participant K as Object Manager
  participant B as bash
  participant M as msys-2.0.dll
  R->>P: describe(logonSid, userSidText)
  P-->>R: capabilitySid, sddl, environment
  R->>K: CreatePrivateNamespaceW(sddl)
  R->>R: DuplicateHandle(..., TRUE)
  R->>B: CreateProcessW(env, {handle} → H)
  B->>M: exec / fork
  M->>K: cygpid section、管道、winpid（capability SID）
  M->>M: fork：CreateProcessW 前 dsh_export_environment()
```

### 2.3 安全属性

- capability SID 每次执行随机生成，且位于用户自己的账户 authority（`S-1-5-21-…`）内，是合法 SID，不需要伪造 authority。
- 命名空间 SDDL 同时授予 Authenticated Users 与 capability SID，并标记为 Low 完整性。
- **标记（`DSH_MSYS2_PRIVATE_NAMESPACE=1`）才是 opt-in**：仅有陈旧或用户自造的句柄不会让普通 shell 进入私有命名空间。
- 值存在但非法时直接 `api_fatal`，绝不静默退回 `\BaseNamedObjects`。
- 未知契约版本或 provider 抛错时 runner 失败关闭：绝不启动一个没有兑现命名空间承诺的子进程。

以下事情是**刻意不做**的：

- 不削弱文件边界：工作区、临时目录等 ACL 授权完全不变，capability SID 只出现在运行时自己创建的**内核对象** DACL 里；
- 知道 SID 文本并不足以访问这些对象：访问检查要求调用方令牌携带该 SID，而它只存在于那一个受限子进程的 restricting 列表里；
- 不跨执行存活：runner 拆掉进程树时，命名空间与句柄一并销毁。

### 2.4 术语

| 术语 | 本文含义 |
| --- | --- |
| 受限令牌 | 带 deny-only restricting SID 列表的令牌；访问检查执行两次 |
| restricting SID | 该列表中的一项；两次检查都必须授予 |
| capability SID | 每次执行随机生成的 SID，授予命名空间并加入 restricting 列表；**不是** Windows 应用能力 SID（`S-1-15-3-…`） |
| 私有命名空间 | 每次执行创建的 Object Manager 目录；不使用 `\BaseNamedObjects` |
| 命名空间 provider | 描述每次执行的身份、命名空间与子进程环境的策略模块 |

---

## 3. 沙箱侧

### 3.1 接口

```ts
export interface PrivateNamespaceProvider {
  /** 契约版本；目前支持 1，核心拒绝其他值。 */
  readonly contractVersion: number
  /**
   * 描述命名空间。抛错会中止 init()（失败关闭：绝不在没有命名空间的
   * 情况下启动子进程）。
   */
  describe(input: { logonSid: NativePtr; userSidText: string }): PrivateNamespaceSpec
}

export interface PrivateNamespaceSpec {
  capabilitySid: string
  sddl: string
  environment: readonly (readonly [name: string, value: string])[]
}
```

### 3.2 核心机制

`createPrivateNamespace(api, provider, logonSid, token)`：

1. 拒绝 `contractVersion !== 1`；
2. 调用 `describe()` 并校验 SID 文本；
3. 用 `ConvertStringSidToSidW` 转换 SID；
4. 用 provider 的 SDDL 调用 `CreatePrivateNamespaceW`；
5. 用 `DuplicateHandle(..., TRUE, ...)` 复制根句柄，使子进程可继承；
6. 把环境中的 `{handle}` 展开为复制后的句柄值；
7. 返回一个 owner，其 `destroy()` 只关闭一次句柄、只销毁一次命名空间。

核心保持与 MSYS2 无关：它只认识 SID、命名空间、句柄和 SDDL。

### 3.3 provider 模块（MSYS2 策略）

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

### 3.4 runner 与策略布线

- runner 参数：`--private-namespace-provider <specifier>`（在参数循环中解析，未知参数直接失败）；
- 策略字段：`SandboxPolicy.privateNamespaceProvider?: string`，经 `sandbox-local` 传到 runner 参数；
- runner 用 `import()` 加载模块，接受命名导出 `provider`、默认导出，或直接实现契约的模块。

---

## 4. 运行时侧

### 4.1 环境契约

| 变量 | 含义 | 非法值 |
| --- | --- | --- |
| `DSH_MSYS2_PRIVATE_NAMESPACE` | `1` 表示启用私有命名空间 | 缺失 → 全局命名空间 |
| `DSH_MSYS_NAMESPACE_HANDLE` | 可继承根句柄，十六进制文本 | `Invalid DSH_MSYS_NAMESPACE_HANDLE` |
| `DSH_MSYS_NAMESPACE_SID` | capability SID 文本 | `requested without a capability SID` |

### 4.2 三种子进程模型，一个读取器

| 子进程类型 | Win32 环境块 | `child_info.moreinfo` |
| --- | --- | --- |
| 普通进程 | 完整 | 不适用 |
| spawn/exec | **精简**（只有特殊变量） | 存在 |
| fork | 继承父进程（父进程若经过 exec，则也是**精简**） | 不存在 |

因此 `dsh_getenv` 先读 Win32 块，只对非 fork 子进程回退到 `getenv`（可读到 spawn 信息）：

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

### 4.3 解析与校验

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

SID 以文本形式缓存（`dsh_namespace_sid_text`），导出环境时无需再次查询。

### 4.4 四个 DACL 挂接点

**cygpid section**（父子进程竞争创建/打开）：

```c
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, cygheap->user.sid ());
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, FILE_MAP_READ, well_known_world_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, namespace_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, well_known_system_sid);
```

**匿名管道**（命令替换、管道）：

```c
SECURITY_ATTRIBUTES *sa = sec_none_cloexec (mode);
if (dsh_private_namespace_sid ())
  sa = dsh_pipe_sa (char_sa_buf, sa->bInheritHandle);
```

**sigwait 管道**（创建时运行时还没有 `pinfo`）：

```c
PSECURITY_ATTRIBUTES sa = namespace_sid
  ? sec_user_nih ((PSECURITY_ATTRIBUTES) char_sa_buf, cygheap->user.sid (),
                  namespace_sid, GENERIC_ALL)
  : &sec_none_nih;
```

**winpid 符号链接**（`SYMBOLIC_LINK_QUERY` 必须显式授予）：

```c
InitializeObjectAttributes (&attr, &sym_str, OBJ_CASE_INSENSITIVE,
                            get_shared_parent_dir (),
                            dsh_shared_object_sd (alloca (sizeof (SECURITY_DESCRIPTOR)
                                                          + MAX_DACL_LEN (2)),
                                                  SYMBOLIC_LINK_QUERY));
```

### 4.5 fork 修复

```c
/* frok::parent，紧接 CreateProcessW 之前 */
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

本运行时的 `%p` 已自带 `0x` 前缀；写成 `"0x%p"` 会得到 `0x0x…`，子进程会以 `Invalid DSH_MSYS_NAMESPACE_HANDLE` 拒绝。

### 4.6 失败关闭的 PID 检查（保留）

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

### 4.7 构建变体

| 变体 | 大小 | 内容 |
| --- | --- | --- |
| clean | 19,962 B | 仅修复 |
| dev | 26,467 B | 修复 + `dsh_diag` 日志 |

`DSH_RUNTIME_PATCH_VARIANT=dev` 选择诊断版，日志写入 `$TMP/dsh-diag.log`；`.gitattributes` 已把 `*.patch` 固定为 `eol=lf`。

---

## 5. 日志框架

### 5.1 为什么不用 `debug_printf`

`debug_printf` 只在调试器或 `strace` 附着时存在，而这个故障恰好在 `strace` 拖慢进程后消失。任何依赖 `strace` 的观测都会改变被观测的时序。

因此诊断以追加方式写入由环境变量定位的文件，在正常全速运行下也有效：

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

### 5.2 日志点

| 日志 | 位置 | 字段 | 回答的问题 |
| --- | --- | --- | --- |
| `DSHBOOT` | `sigproc_init` | pid、sid 是否存在 | 本进程是否加载了补丁运行时 |
| `DSHWINPID create` | `pinfo::create_winpid_symlink` | winpid、cygpid、NTSTATUS、SD 来源 | 链接是否创建成功 |
| `DSHWINPID open-fail` | `cygwin_pid` | winpid、NTSTATUS | 父进程为何解析不到子进程 |
| `DSHWINPID query` | `cygwin_pid` | winpid、NTSTATUS | 查询是否成功 |
| `DSHFORK spawned` | `frok::parent` | winpid | `CreateProcessW` 是否成功 |
| `DSHFORK parent` | `frok::parent` | winpid、child_pid | `cygwin_pid()` 返回了什么 |
| `DSHFORK sync-fail` | `frok::parent` | winpid、retry、exit code | 子进程是否死在同步点之前 |
| `DSHFORK pinfo-fail / remember-fail / dllsync-fail / attach-fail` | `frok::parent` | child pid | 后段哪一步失败 |
| `DSHCHILD enter / fixups-ok` | `frok::child` | winpid | 子进程是否完成初始化 |
| `DSHPIPE create / close` | `fhandler_pipe` | SA 类型、status | 管道是否用了 capability DACL |
| `DSHWRITE` | `write` 包装 | fd、device、errno | 写入是否失败 |
| `DSHCPID alloc` | `create_cygwin_pid` | pid、NTSTATUS、计数器 | pid 槽位探测是否正常 |

### 5.3 一次失败运行的样子

```
DSHBOOT pid=16032 sid=present
DSHFORK parent   winpid=44700 child_pid=1111
DSHWINPID create winpid=26000 cygpid=1111 status=0x0 sd=capability
DSHWINPID query  winpid=44700 status=0x0
DSHCHILD fixups-ok winpid=44700
DSHWINPID create winpid=36384 cygpid=1131 status=0x0 sd=capability
```

子进程解析成功、链接存在、查询成功，fork 仍然失败——正是这组证据把调查从 DACL 推向了环境。

### 5.4 注意事项

多进程并发追加同一文件，在高负载下可能交错或丢行。因此 dev 构建用于「一次回答一个问题」；遇到顽固案例，先切换为每进程一个文件（`dsh-diag-<winpid>.log`）再下结论。

---

## 6. 迭代记录

每一步记录 **现象**（命令与原始输出）、**调试**（运行了什么、日志说了什么、排除了什么）、**修复**（代码）与 **验证**（命令与输出）。日志来自诊断构建，追加写入 `$TMP/dsh-diag.log`，因此能在 `strace` 会掩盖故障的全速运行下保留下来。

### 第 1 步 —— fork 子进程在 DLL 初始化阶段死亡

**现象。**

```
$ bash -c 'echo hi'
hi
$ bash -c 'echo $(echo nested)'
      0 [main] bash (35132) ... fatal error in forked process
$ git commit --allow-empty -m x
error: cannot fork() for maintenance: Resource temporarily unavailable
```

**调试。** `strace` 一加故障就消失，所以第一步是不再依赖它：`dsh_diag()` 追加写文件，并在 `sigproc_init` 打 `DSHBOOT`，证明哪些进程加载了补丁运行时。

```
DSHBOOT pid=16032 sid=present
DSHBOOT pid=42844 sid=present
DSHBOOT pid=11880 sid=present
```

崩溃的子进程打完 `DSHBOOT` 后**没有任何后续日志**——它死在 fork 初始化内部，连第一个管道都没创建。这排除了 DACL 是该崩溃原因，指向环境读取：fork 子进程的 `child_info_fork` 没有 `moreinfo`，而读取代码假设它存在。

**修复。**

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

**验证。** smoke 输出：

```
command substitution works
pipeline works
```

日志里出现了此前从未出现的管道创建：

```
DSHPIPE create sa=dsh psize=65536 mode=0x10000 status=0x0 r=0x2B8 w=0x2BC   (dsh-diag3.log:35)
```

### 第 2 步 —— `cygpid.<pid>` section 被拒

**现象。** fork 偶发失败，除了一句 `Resource temporarily unavailable` 没有任何错误文本，也没有日志指向 section。

**调试。** 失败运行的跟踪打印出令牌侧的拒绝：

```
NtSetInformationToken (TokenDefaultDacl), 0xC0000022
```

并且 `cygpid.<pid>` 的打开被拒。section 的 DACL 来自令牌默认 DACL——只有用户 SID，没有 capability SID，第二轮检查因此拒绝按名重开。父子进程竞争创建该 section，所以故障是偶发的。

**修复。**

```c
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, cygheap->user.sid ());
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, FILE_MAP_READ, well_known_world_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, namespace_sid);
status = RtlAddAccessAllowedAce (dacl, ACL_REVISION, GENERIC_ALL, well_known_system_sid);
```

**验证。** 100 次 fork 循环不再出现 open-denied；剩余失败后移到下一阶段，这才让下一步暴露出来。

### 第 3 步 —— exec 出的子进程丢失 signal pipe

**现象。**

```
$ git commit --allow-empty -m hook
couldn't create signal pipe, Win32 error 5
```

**调试。** 同一个读取器在 bash 里正常，在 exec 出的子进程里返回空。同一次运行对比两个进程：

```
DSH namespace marker: len 1 value '1'      (bash)
DSH namespace marker: len 0 value ''       (exec'd child)
```

Cygwin 给 spawn/exec 子进程的 Win32 块里只有特殊变量，其余在 spawn 信息里。第 1 步的 fork 保护恰好排除了这里需要的回退路径。

**修复。** 把回退扩展到 spawn/exec 子进程（即上面的 `type != _CH_FORK` 分支），并给 sigwait 管道 capability SID：

```c
PSECURITY_ATTRIBUTES sa = namespace_sid
  ? sec_user_nih ((PSECURITY_ATTRIBUTES) char_sa_buf, cygheap->user.sid (),
                  namespace_sid, GENERIC_ALL)
  : &sec_none_nih;
```

**验证。** hook 与 exec 工具恢复，exec 出的子进程日志变为：

```
DSH namespace marker: len 1 value '1'
```

### 第 4 步 —— 匿名管道

**现象。** 第 1 步修好崩溃后，命令替换与管道仍然没有输出或报权限错误。

**调试。** 最早的诊断构建只记录 `DSHPIPE close`，`sa=` 字段是后来给创建路径加日志时才出现的，因此本步没有保存「修复前」日志行。现有日志里是修复后的创建记录：

```
DSHPIPE close handle=0x484                                                 (dsh-diag.log，早期构建)
DSHPIPE create sa=dsh psize=65536 mode=0x10000 status=0x0 r=0x2B8 w=0x2BC  (dsh-diag3.log:35)
```

「修复前使用令牌默认 DACL」这一判断来自代码路径（`NULL` 安全属性 → 默认 DACL），不是来自日志行；文档明确区分这一点，而不是用一条看似存在的日志掩盖差异。

**修复。**

```c
SECURITY_ATTRIBUTES *sa = sec_none_cloexec (mode);
if (dsh_private_namespace_sid ())
  sa = dsh_pipe_sa (char_sa_buf, sa->bInheritHandle);
```

**验证。**

```
command substitution works
pipeline works
DSHPIPE create sa=dsh psize=65536 mode=0x10000 status=0x0 r=0x2B8 w=0x2BC  (dsh-diag3.log:35)
```

### 第 5 步 —— AF_UNIX socket 管道（错误猜测）

**现象。** git 本地传输：

```
$ git ls-remote r1
fatal: packet write with format failed: Permission denied
```

**调试。** 此运行时的 `socketpair(AF_UNIX)` 由 `NULL` 属性的命名管道实现，看起来是同一个 bug。于是加 `DSHSOCKPIPE create` 日志确认该路径是否被使用——结果它**从未出现**，失败运行里也没有。

**修复。** 仍然做了受控实验，给 DACL 加上 capability SID：

```c
sa = dsh_pipe_sa (char_sa_buf, inherit);
```

**验证。** 行为不变，`DSHSOCKPIPE` 依旧不出现。该路径不是此 git 传输使用的路径；改动保留为加固，并明确**不是**最终解法。记录这一步，是因为一个被写下来的错误猜测能省掉后来者同样的弯路。

### 第 6 步 —— `winpid` 链接与静默的零

**现象。** 同样的 `EACCES`，没有任何诊断输出。

**调试。** 在 create、open、query 三处加 `DSHWINPID` 日志。一次失败运行显示：

```
DSHWINPID create winpid=9800  cygpid=1110 status=0x0 sd=capability
DSHWINPID query  winpid=44700 status=0x0
DSHFORK parent   winpid=44700 child_pid=1111
```

没有 `open-fail`——这些运行里链接存在、查询成功，fork 仍然在后面失败。这排除了「符号链接总是被拒」，把调查推向 fork 子进程自身的启动。代码层面的问题仍然成立：当 open 真的失败时，`cygwin_pid()` 返回 `0`，而 `0` 同时也是「我是子进程」，父进程于是静默走进子进程路径。

**修复。** 给链接授予 `SYMBOLIC_LINK_QUERY`，并对非正结果失败关闭：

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

**验证。** 故障不再静默：

```
fork: Resource temporarily unavailable
probe rc=11
```

这是诚实的进展而非修复：错误路径被消除，真正的路径显露出来。

### 第 7 步 —— 根因：`exec` → `fork` 丢失命名空间身份

**现象。** 父进程能解析自己的 PID，`EAGAIN` 依旧。诊断仍写入文件。

**调试。** 开着 `strace` 对比两条启动链：

| 启动链 | 结果 |
| --- | --- |
| `strace → perl → fork` | 通过 |
| `strace → bash → exec perl → fork` | 失败 |

所以「strace 拖慢就成功」是错的：决定性因素是中间的 MSYS exec。失败运行中 fork 子进程记录：

```
DSH namespace marker: len 0 value ''          (该次运行的 dsh-diag.log)
DSH namespace handle: not requested          (该次运行的控制台/跟踪)
```

而它的父进程有标记。第二行来自失败报告里的跟踪，**不在** `dsh-diag.log` 中：早期构建没有记录句柄判定。子进程于是把对象建到全局命名空间，仍在私有命名空间的父进程解析不到它。日志尾部正是这样：

```
DSHFORK parent winpid=37588 child_pid=1422
DSHFORK resumed child=1422
DSHCHILD fixups-ok winpid=37588
DSHWINPID create winpid=42876 cygpid=1422
(no further lines)                                        (dsh-cpid2.log:132-136)
```

Cygwin 的环境模型解释了原因：MSYS `exec` 出来的进程持有**精简的 Win32 块**，完整变量在 spawn 信息里；下一次 `fork` 继承精简块，又没有 spawn 信息可回退。

**修复。**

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
/* frok::parent，紧接 CreateProcessW 之前 */
dsh_export_environment ();
rc = CreateProcessW (forking_progname, GetCommandLineW (), ...);
```

**两次弯路，均如实记录。**

1. 第一版写成 `"0x%p"`；`%p` 本身已带前缀，子进程收到 `0x0x…` 后中止：
   ```
   fatal error in forked process - Invalid DSH_MSYS_NAMESPACE_HANDLE
   dofork: child -1 - forked process ... died unexpectedly, exit code 0xC0000142
   ```
2. 辅助函数被放在它调用函数的声明之前，导致编译失败；补两行原型解决。

**验证。**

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

同一仓库、`restricted` + `workspace-write`、无 `strace`；移除诊断重新构建后结果一致。

## 7. 结果

| 能力 | 之前 | 之后 |
| --- | --- | --- |
| `$(...)` / 管道 | 被拒 | 正常 |
| `exec` 工具、git hook | 崩溃 | 正常 |
| `git ls-remote` / 本地 `clone` | `EACCES` / `EAGAIN` | 正常 |
| 写边界 | 生效 | 生效 |

部署的正式构建：`msys-2.0.dll` sha256
`c4c3a1b3bf197c464130e5b19efc17e9e7eef061324a97279be42c41a039d04b`；
二进制核验无 `DSHBOOT`/`DSHWRITE`/`DSHCPID` 标记，且 `DSH namespace marker` 存在。

---

## 8. 泛化：任何自带的 MSYS2/Cygwin 运行时（包括 Git for Windows）

这一点值得重点强调：该故障不是 MSYS2 UCRT64 独有的，而是**受限令牌下的 Cygwin 系运行时**的共性，而 Git for Windows 自带的正是这样一个运行时。

Git for Windows 自带 `msys-2.0.dll`，并用它运行 `sh.exe`——git 执行 hook、别名和 `!` 命令时走的就是这个 shell。把该 shell 放进同样的令牌，就会得到同样的特征：

```
couldn't create signal pipe, Win32 error 5
fork: Resource temporarily unavailable
```

每一步的机制都相同：令牌的第二轮访问检查拒绝运行时的 `cygpid` section、sigwait 管道和 `winpid` 链接；这些修好之后，`exec` → `fork` 的环境精简又以同样的方式破坏命名空间身份。整个分析与 UCRT64 环境、与具体 MSYS2 版本都无关。

哪些能泛化、哪些不能：

| 部分 | 是否泛化 | 说明 |
| --- | --- | --- |
| 命名空间 provider 契约（身份 + 命名空间 + 环境） | **是** | 与运行时无关，任何 provider 都能描述自己的命名空间策略 |
| 对象模型分析（section、管道、符号链接） | **是** | Cygwin 的对象集合相同 |
| `exec` → `fork` 环境结论 | **是** | 每个 Cygwin 系运行时都是同一套环境模型 |
| 具体的 `msys-2.0.dll` 补丁 | 否 | 与版本相关，需要 rebase 到 Git 自带运行时的源码 |
| 补丁模式（DACL + 失败关闭 PID + fork 前导出） | **是** | 约六个小 hunk |

因此实际主张是：**沙箱侧一个命名空间 provider 契约，运行时侧一套补丁模式**，同一类「受限令牌破坏自带 shell」的故障对 Git for Windows 同样消失。这比「MSYS2 能用了」更强：任何自带 Cygwin shell 的工具（Git for Windows、MSYS2 本身、Cygwin 安装）都可以在不放开沙箱的前提下被支持。

把补丁移植到 Git for Windows 需要把 hunk rebase 到它自己的 `msys-2.0.dll` 源码，并重跑同一套探针；补丁与版本相关，诊断结论不相关。

---

## 9. 复现步骤

1. 用仓库脚本构建并部署 patched runtime（`scripts/xmake-msys2-runtime.sh`、`scripts/deploy-msys2-runtime.sh`；诊断版设置 `DSH_RUNTIME_PATCH_VARIANT=dev`）。
2. 把 active DSH core provider 扩展点补丁（`patches/dsh-core/0001-dsh-provider-seam.patch`）应用到用于运行时的 DSH 源码/构建。
3. 把仓库根目录的插件包安装到 DSH profile，新建会话并选择 `bash-ucrt64` agent preset；该 preset 的 executor 会为受限调用提供 `privateNamespaceProvider`。
4. 在已应用 `patches/dsh-core/0001-dsh-provider-seam.patch` 的 DSH 构建上的受限 UCRT64 会话中执行（官方 0.3.0-rc.2 不包含该补丁）：

```bash
/usr/bin/perl scripts/msys2-runtime/check-fork-pid.pl
git init -q r1 && git -C r1 -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m init
git ls-remote r1
git clone r1 c1
```

预期：探针 `rc=0`、`ls-remote rc=0`、`clone ok`。

---

## 10. 设计说明

1. MSYS2 专属策略保留在插件的 provider 模块（`msys2-namespace.mjs`）中；沙箱只携带通用的 capability SID、命名空间描述与子进程环境契约。
2. 接口放在 Windows ACL 沙箱侧：它描述的是每次执行的对象命名空间，而非 MSYS2 专属行为。
3. provider 通过每次调用的 sandbox policy 传递给 runner，因此作用域仅限本次请求的命令。
4. 运行时补丁锁定在已验证的 `msys2-runtime` 版本；当 patched runtime marker 或配置的哈希校验失败时，插件 fail closed。

---

## 附录 A —— 补丁范围

| 区域 | 文件 |
| --- | --- |
| 运行时 | `fork.cc`、`mm/shared.cc`、`pinfo.cc`、`sigproc.cc`、`fhandler/pipe.cc`、`fhandler/socket_unix.cc`、`local_includes/security.h` |
| dsh-core | `patches/dsh-core/0001-dsh-provider-seam.patch`：`sandbox-windows-acl`、`sandbox-local`、`sandbox`、`win32-process` provider 扩展点 |
| 插件 | `host.js`、`index.js`、`presets.js`、`preset-source.js`、`preset-data.js`、`client.js`、`prompt.js`、`msys2-namespace.mjs`、`cordis.patch.yml` |

插件架构不修改 DSH 源码；使用 DSH 的 agent preset API。受限运行时还需要本仓库 `patches/dsh-core/` 维护的 active DSH core provider 扩展点补丁，并应用到 DSH 构建；官方 stock 0.3.0-rc.2 不包含该补丁。

## 附录 B —— 已知限制

- preset 实现的单元测试已通过；仍需在新建的 `bash-ucrt64` preset 会话上完成端到端验证。
- 官方 DSH `0.3.0-rc.2` 缺少 provider 扩展点，因此该 stock 构建上的受限 `bash-ucrt64` 执行失败（`couldn't create signal pipe, Win32 error 5`）。preset 可以注册、`danger-full-access` 可用；这是 stock 构建缺少运行时补丁。active DSH core 补丁维护在 `patches/dsh-core/`，需要把它应用到 DSH 构建。
- 运行时构建脚本已在干净的 MSYS2 UCRT64 工具链上完成端到端验证（包构建与部署 dry-run）。
- 运行时补丁锁定在 `msys2-runtime` 3.6.12；更新运行时版本需要 rebase。
- AF_UNIX 那处改动未验证（见第 5 步）。
- Git for Windows 需要它自己的运行时补丁。
- 第一版仅注册 `bash-ucrt64` preset（跟随 shipped `standard` 组合）；`minimal` / `ptc` 与 persistent shell 尚未启用。

---

## 附录 C —— 证据索引

上文引用的每条日志及其来源。"诊断日志"指从某次运行中复制出来的 `dsh-diag.log`，副本在本仓库的 `docs/history/logs/` 目录。

| 引用 | 来源 |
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
| `DSHSOCKPIPE` | **所有诊断日志中均不存在**（支持第 5 步结论） |
| `DSHWRITE` | **所有诊断日志中均不存在** |
| `DSHFORK hold-fail` | **不存在**（hold-everything 分支从未触发） |
| `DSH namespace handle: not requested` | 失败运行的控制台/跟踪，**不在** `dsh-diag.log` |
| `cannot resolve Cygwin pid` | 控制台/跟踪，**不在** `dsh-diag.log` |
| `fatal error in forked process - Invalid DSH_MSYS_NAMESPACE_HANDLE` | 控制台 stderr，**不在** `dsh-diag.log` |

三条值得记录的交叉验证结论：

1. 第 6 步的 `winpid` / `query` / `parent` 三行取自**同一次运行**，因此「链接建好、查询成功，fork 仍失败」是同一份 trace，不是多次运行的拼接；
2. `DSHSOCKPIPE` 与 `DSHWRITE` 在所有诊断日志中都不存在，这是第 5 步结论的**正面证据**；
3. 第 4 步的「修复前」状态没有日志行，文档如实说明，而不是暗示它存在。

---

## 插件仓库

本文讨论的全部内容——`bash-ucrt64` 插件包、运行时补丁与诊断版、构建/部署脚本、回归探针、归档日志，以及本文的中英两版——都已发布在 <https://github.com/HuanzuoSP/dsh-bash-ucrt64>。
