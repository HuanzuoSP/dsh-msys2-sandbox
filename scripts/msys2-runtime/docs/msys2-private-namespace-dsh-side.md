# DSH 侧适配：私有对象命名空间是怎么"造出来、交出去、再收回"的

> 结论先行：DSH 不修改操作系统、不给进程增加身份，只做三件事——
> **① 为每次受限执行造一个私有对象命名空间；② 生成一把只属于这次执行的随机"钥匙"（capability SID）；③ 把"房间句柄 + 钥匙 + opt-in 标记"通过继承句柄和环境变量交给 bash。**
> 运行时补丁（见 [`msys2-private-namespace-code-analysis.md`](msys2-private-namespace-code-analysis.md)）负责在每个对象 DACL 里用这把钥匙；两边只通过**一个继承句柄 + 三行环境变量**耦合。

> 这套 DSH 侧改动的插件化方案见 [`dsh-sandbox-private-namespace-provider-rfc.md`](../../../docs/dsh-sandbox-private-namespace-provider-rfc.md)；其 active DSH core 补丁在 [`patches/dsh-core/0001-dsh-provider-seam.patch`](../../../patches/dsh-core/0001-dsh-provider-seam.patch)（应用说明见 [`patches/dsh-core/README.md`](../../../patches/dsh-core/README.md)）。

涉及代码：

| 位置 | 角色 |
| --- | --- |
| `packages/sandbox/sandbox-windows-acl/src/index.ts` | 生命周期：init → grant → spawn → dispose |
| `.../src/private-namespace.ts` | 通用机制：SID 转换、boundary、`CreatePrivateNamespaceW`、可继承副本、`{handle}` 展开与释放 |
| `.../src/token.ts` | 受限令牌、logon SID、完整性级别、默认 DACL |
| `.../src/workspace-sid.ts` | 工作区/临时目录的确定性写 SID |
| `.../src/spawn.ts` | 受限令牌下的进程创建（Job、stdio） |
| `.../src/acl.ts`、`win32-abi.ts`、`ffi.ts` | ACE 授予、原生 API 绑定 |
| `packages/bash-ucrt64/index.js` | 插件：argv 重定向、UCRT64 环境、防伪造、策略开关（写入 `privateNamespaceProvider`） |
| `packages/bash-ucrt64/msys2-namespace.mjs` | MSYS2 专属策略：随机 capability SID、SDDL、`DSH_MSYS_*` 环境条目 |

> 2026-12-13 更新：沙箱核心已改为 provider 扩展点（见 [RFC](../../../docs/dsh-sandbox-private-namespace-provider-rfc.md)）。`msys2-namespace.mjs` 以 `export const provider = { contractVersion, describe }` 暴露；runner 用 `--private-namespace-provider <file URL>` 加载，核心负责创建命名空间并把 capability SID 放进 restricting 列表。端到端探针与完整 smoke 已通过（`marker=1`、随机 SID、fork/exec/命令替换/管道全部成功）。

---

## 1. 总览

```mermaid
flowchart TB
  subgraph 插件层[bash-ucrt64/index.js]
    A1[argv → bash.exe -c]:::p
    A2[resolve → UCRT64 env]:::p
    A3[删除用户可伪造的 DSH_*]:::p
    A4[privateObjectNamespace = true]:::p
  end
  subgraph 沙箱层[index.ts]
    B1[init：解析 mode/workspace/temp]:::s
    B2[createMsysPrivateNamespace]:::s
    B3[createRestrictedToken + 能力 SID]:::s
    B4[restrictTokenIntegrity + 默认 DACL]:::s
    B5[spawn：注入 env + 继承句柄]:::s
  end
  subgraph 原语层
    C1[msys-namespace.ts]:::n
    C2[workspace-sid.ts]:::n
    C3[token.ts]:::n
  end
  subgraph 运行时[msys-2.0.dll 补丁]
    D1[读 env：marker/handle/SID]:::r
    D2[RootDirectory = 命名空间句柄]:::r
    D3[对象 DACL 追加 capability SID]:::r
  end
  A4 --> B1 --> B2 --> C1
  B1 --> C2 --> B3
  B3 --> C3
  B2 --> B3 --> B4 --> B5
  B5 --> D1 --> D2 --> D3
```

---

## 2. 插件层：把 bash 变成"被约束的 argv[0]"

`retargetExecutor()` 在运行时替换已挂载执行器的两个方法：

```js
executor.argv = function argv(spec) {
  return [bashPath, '-c', spec.command]          // 不经过 pwsh，直接 bash -c
}

executor.resolve = function resolve(request) {
  const env = { ...ucrt64Env(msys2Root, process.env.PATH), ...(spec.env ?? {}) }
  delete env.DSH_MSYS2_PRIVATE_NAMESPACE          // 用户不能伪造能力
  delete env.DSH_MSYS_NAMESPACE_HANDLE
  delete env.DSH_MSYS_NAMESPACE_SID
  const sandboxPolicy = spec.sandboxPolicy?.mode === 'read-only' || spec.sandboxPolicy?.mode === 'workspace-write'
    ? { ...spec.sandboxPolicy, privateObjectNamespace: true }
    : { ...spec.sandboxPolicy, privateObjectNamespace: false }
  return { ...spec, env, dshEnv, sandboxPolicy }
}
```

| 适配点 | 作用 | 为什么必须在这一层 |
| --- | --- | --- |
| 替换 `argv()` | 命令被包成 `bash.exe -c <cmd>`，`argv[0]` 是可信绝对路径 | `confine()` 只会包装 `argv(spec)` 的结果；不改这里，命令仍会落到 pwsh |
| 包装 `resolve()` | 注入 `MSYSTEM`/`MSYSTEM_PREFIX`/`MINGW_*`/`GOROOT`/`PATH` | 子进程需要 UCRT64 环境；这一步发生在 spawn 之前 |
| 删除三个 `DSH_*` | **防伪造**：用户 env 写 `DSH_MSYS2_PRIVATE_NAMESPACE=1` 不生效 | 能力标记只能由 runner 在 spawn 时注入 |
| 设置 `privateObjectNamespace` | 只在只读/工作区写模式打开 | `danger-full-access` 走系统命名空间，不引入额外失败面 |

注意 `ucrt64Env()` 里 `PATH` 的前两段（`<root>\ucrt64\bin`、`<root>\usr\bin`）会被去重后重新前插——这保证了隔离根优先于日常 MSYS2。

---

## 3. 沙箱层 `init()`：一次性的身份与对象准备

```ts
const tempDir = this.mode === 'read-only' || this.tempDirOption === null ? null : this.tempDirOption
// …校验 tempDir 存在、与工作区不相交、写 SID 已提供…

if (this.manageDacls) {
  for (const path of this.writableDirs) grantWrite(api, path, this.writeSidPtr, lowLabelSid, worldSid)
  if (tempDir !== null) grantWrite(api, tempDir, this.tempWriteSidPtr, lowLabelSid, worldSid)
}

const logonSid = findLogonSid(api, currentToken)
if (this.msys2PrivateNamespace) {
  this.msysNamespace = createMsysPrivateNamespace(api, logonSid, currentToken)
  this.sidAllocations.push(this.msysNamespace.sid)
}

restrictedToken = createRestrictedToken(
  api, currentToken, logonSid, writeSids, { world: worldSid },
  this.mode,
  this.msysNamespace === undefined ? [] : [this.msysNamespace.sid],
)
restrictTokenIntegrity(api, restrictedToken, lowLabelSid)
setTokenDefaultDaclGrant(api, restrictedToken, this.tempWriteSidPtr ?? this.writeSidPtr ?? worldSid)
```

顺序里有三个"必须"：

1. **先授文件 ACE，再建令牌**：`grantWrite` 给工作区树/临时目录打上写 SID 的 ACE，并把其余部分标记为 Low；令牌随后才带上该 SID。
2. **先建命名空间，再建令牌**：能力 SID 在创建令牌时就要放进 restricting 列表。
3. **最后设默认 DACL**：新对象（匿名管道、同步对象）的 DACL 取自令牌默认 DACL，这里补一个 restricting SID，避免运行时"自己创建、自己打开"被拒。

---

## 4. 受限令牌：能力 SID 是怎么进去的

```ts
const restrictingSids = buildRestrictingSids(mode === 'read-only'
  ? [logonSid, known.world, ...additionalSids]
  : [logonSid, known.world, ...writeSids, ...additionalSids])

api.createRestrictedToken(
  currentToken,
  abi.DISABLE_MAX_PRIVILEGE | abi.WRITE_RESTRICTED,
  0, null,   // 不禁用任何 SID
  0, null,   // 不删除任何特权
  restrictingSids.length / abi.SID_AND_ATTRIBUTES_SIZE,
  restrictingSids,
  tokenSlot,
)
```

| 参数 | 取值 | 含义 |
| --- | --- | --- |
| Flags | `DISABLE_MAX_PRIVILEGE \| WRITE_RESTRICTED` | 去掉最大特权、启用受限写检查 |
| restricting SIDs | `[logon, world, writeSIDs…, capability]` | **双轮检查的第二轮名单**；`capability` 就是运行时补丁要匹配的那个 |
| disabled SIDs | 无 | 不禁用用户/组，第一轮检查照常 |
| deleted privileges | 无 | 权限靠 restricting 列表限制，不靠删特权 |

运行时补丁的 DACL 必须同时含"用户 SID（第一轮）"和"capability SID（第二轮）"，根源就在这里。

---

## 5. 命名空间：随机 SID + 登录会话边界 + 显式可继承句柄

```ts
const random = randomBytes(16)
const namespaceSidText = tokenUserSidText(api, currentToken, random.readUInt32LE(0))
// S-1-5-21-<domain…>-<随机 RID>：沿用账户 SID 的 authority，只替换最后一个子授权

boundary = api.createBoundaryDescriptorW(`dsh-msys-${randomUUID()}`, 0)
api.addSidToBoundaryDescriptor(boundarySlot, logonSid)

const sddl = `D:(A;OICI;0x0002000F;;;AU)(A;OICI;0x0002000F;;;${namespaceSidText})S:(ML;OICI;NW;;;LW)`
namespace = api.createPrivateNamespaceW(attributesPtr, boundary, `dsh-msys-${randomUUID()}`)

// 命名空间句柄不能只靠 HANDLE_FLAG_INHERIT 变成可继承，必须复制一个可继承副本
api.duplicateHandle(currentProcess, namespace, currentProcess, slot, 0, 1, DUPLICATE_SAME_ACCESS)
```

| 设计 | 原因 |
| --- | --- |
| `S-1-5-21-…-随机 RID` | 不发明新 authority；`ConvertStringSidToSidW` 直接合法；与内置 SID 不可能冲突 |
| boundary = logon SID | 同一次登录内可见，跨用户/跨会话不可见，比"用户 SID"更窄 |
| DACL = `AU` + capability | `AU` 保持普通进程可观测（兼容），capability 让受限进程能进入 |
| `Low` 完整性 | 与文件侧 `grantWrite` 的 Low 标签配对 |
| `DuplicateHandle(…, 1, …)` | 句柄继承必须在**句柄本身**上带 inherit 标志，父进程句柄表改不了 |

`uniqueSidInUserAuthority()` 还会拒绝非 `S-1-5-21` 前缀的令牌（例如服务账户），并避开 `0` 和当前账户 RID——失败即抛错，不静默退化。

---

## 6. 写身份：确定性 SID 与临时目录隔离

```ts
export function workspaceWriteSid(workspaceRoot: string): string {
  const digest = createHash('sha256').update(workspaceRoot, 'utf8').digest()
  return `S-1-4-${a}-${b}`            // 同一工作区跨会话恒定
}

export function tempWriteSid(tempDir: string): string {
  const digest = createHash('sha256').update('temp\0', 'utf8').update(tempDir, 'utf8').digest()
  return `S-1-4-${a}-${b}-1`          // 第三个子授权域分离
}
```

- **工作区 SID 确定性**：同一工作区的所有会话/重启共用同一 SID，ACE 只需在机器上物化一次（后续 `grantWrite` 命中精确 ACE 直接跳过）。
- **临时 SID 每目录一个**：避免兄弟会话互相写对方的临时目录。
- **SID 本身不是秘密**：它的权力完全由"哪些对象带它的 ACE"决定；而只有为该工作区铸造的令牌才携带它。

---

## 7. spawn：环境注入、句柄继承、Job 与 stdio

```ts
const additionalHandles = namespace === undefined ? [] : [namespace.inheritedHandle]
const namespaceEnvironment = [
  ['DSH_MSYS2_PRIVATE_NAMESPACE', '1'],
  ['DSH_MSYS_NAMESPACE_HANDLE', `0x${namespace.inheritedHandle.toString(16)}`],
  ['DSH_MSYS_NAMESPACE_SID', namespace?.sidText ?? ''],
]

// 写进自己的环境 → 子进程继承 PEB 块 → finally 还原
for (const [name, value] of namespaceEnvironment) api.setEnvironmentVariableW(name, value)
try {
  native = spawnSandboxedInherited(api, token, { command, args, cwd, additionalHandles })
} finally {
  restoreNamespaceEnvironment()
}
```

三个细节：

1. **用"改自己的环境"而不是显式传 env 块**：子进程继承 PEB 块，顶层 bash 必然能读到；`finally` 还原，绝不泄漏到后续调用。
2. **句柄走 `additionalHandles`**（`STARTUPINFOEX` 的 handle list），配合第 5 节的可继承副本。
3. **`0x…` 文本格式**是 DSH 与 runtime 的接口：runtime 用 `strtoull(text, &end, 0)` 解析，非法值 `api_fatal`（fail closed）。

`spawnSandboxedInherited` / `spawnSandboxed` 来自 `@deepseek-ai/dsh-win32-process`：前者把子进程放进 kill-on-close Job 并继承 stdio，后者用管道收集输出；两者都以受限令牌作为 `CreateProcessAsUser` 的主令牌。

---

## 8. 三份契约（DSH ↔ runtime）

| 名称 | 生产者 | 消费者 | 语义 | 缺失后果 |
| --- | --- | --- | --- | --- |
| `DSH_MSYS2_PRIVATE_NAMESPACE=1` | runner | runtime | opt-in 标记 | 运行时走上游路径（不隔离） |
| `DSH_MSYS_NAMESPACE_HANDLE=0x…` | runner（可继承副本） | runtime | `RootDirectory` | `api_fatal`（fail closed） |
| `DSH_MSYS_NAMESPACE_SID=S-1-5-21-…` | runner（随机 RID） | runtime | 对象 DACL 的 capability ACE | `api_fatal` |

为什么用环境而不是二进制结构：runtime 补丁无需扩展 `child_info` 布局，升级上游时冲突面最小；fork 子进程继承 PEB 完整块，spawn/exec 子进程由 `child_info` 携带完整环境，两种生命周期都能拿到。

---

## 9. DSH 侧动作 ↔ 运行时挂接点

| DSH 侧动作 | 运行时挂接点 |
| --- | --- |
| 生成 capability SID，放入 restricting 列表 | `sigproc_init` / `prefork` / `pinfo::init` / `fhandler_pipe::create` 的 DACL |
| 注入 `DSH_MSYS_NAMESPACE_SID` | `dsh_private_namespace_sid()` 解析 |
| 注入 `DSH_MSYS_NAMESPACE_HANDLE` | `dsh_private_namespace_root()` 解析 → `get_shared_parent_dir()` 的 `RootDirectory` |
| 注入 `DSH_MSYS2_PRIVATE_NAMESPACE=1` | 所有补丁分支的总开关 |
| 默认 DACL 授予 write/temp/world SID | 兜底路径；运行时对匿名管道仍改成显式 SA（更可控） |
| Low 完整性 + 文件 ACE | 与运行时对象 DACL 无关，管"能写哪些文件" |

---

## 10. 失败与清理

```ts
// 子进程退出后
if (api.closeHandle(this.msysNamespace.inheritedHandle) === 0) throwLastError(…)
destroyMsysPrivateNamespace(api, this.msysNamespace.handle)

// 初始化失败：回滚已授予的 ACE、已分配的 SID、已创建的令牌/命名空间
```

- 命名空间在 `init` 创建、在 `dispose`/子进程退出后 `ClosePrivateNamespace(handle, 1)`；
- 任何一步失败都抛异常并回收已分配资源（SID、boundary、句柄），不留半成品；
- 环境写入失败先还原再抛，避免污染 DSH 进程环境；
- `grantWrite` 的临时目录 ACE 是**可撤销**的，工作区 ACE 是**常驻**的（复用缓存）。

---

## 11. 安全边界（为什么这些设计不能被简化）

| 诱人的简化 | 后果 | 实际做法 |
| --- | --- | --- |
| 不加 capability SID，直接让受限进程用 Everyone | 同沙箱内任意进程可打开他人的管道/共享段 | 每次执行随机 SID，只写进本次对象 DACL |
| 把用户 SID 加进 restricting 列表 | 等于放开用户全局可写位置，文件沙箱失效 | restricting 列表只加 write/temp/能力 SID |
| 让用户 env 决定 `DSH_*` | 用户可伪造"隔离已开启"或指向错误句柄 | 插件删除用户提供的三个变量，仅 runner 注入 |
| 命名空间句柄靠 `SetHandleInformation` 继承 | 继承标志在句柄对象上，改父表无效 | `DuplicateHandle` 复制可继承副本 |
| 用固定 SID 作为能力 | 跨会话可猜测、可重放 | 每次执行 `randomBytes(16)` 派生 |

---

## 12. 如何确认 DSH 侧真的生效

1. **环境门槛**：目标会话里 `marker=1`、`handle=0x…`、`sid=S-1-5-21-…`。
2. **令牌**：`sid` 出现在 restricting 列表（运行时补丁能匹配 DACL 即证明；也可用 `whoami /groups` 看不到 restricting，需要 `GetTokenInformation(TokenRestrictedSids)`）。
3. **命名空间**：`handle` 有效且共享对象建在其下——strace 里 `open_shared` 的名字与 `RootDirectory` 相关，或用 `WinObj` 看 `\Sessions\...\dsh-msys-*`。
4. **行为**：fork / exec / 命令替换 / 管道 / 写边界 + 完整 smoke（见测试提示词）。
5. **反例**：`danger-full-access` 下 `marker` 必须缺失；用户 env 伪造三个变量必须被插件删掉。

---

## 13. 迁移 checklist（把这套适配搬到别的运行时）

- [ ] 明确"能力"是**每次执行随机**的 SID，而不是固定身份。
- [ ] 能力 SID 必须同时进入 restricting 列表与对象 DACL。
- [ ] 命名空间 boundary 用 logon SID；DACL 留一个普通组（如 `AU`）保兼容。
- [ ] 句柄继承用 `DuplicateHandle` 复制可继承副本，并在 spawn 的 handle list 里显式传递。
- [ ] opt-in 标记只能由 runner 注入，插件必须删除用户提供的同名变量。
- [ ] 环境传递要覆盖两种生命周期：fork（继承 PEB）与 spawn/exec（child_info）。
- [ ] 失败关闭：标记存在但参数缺失/非法时 fatal，绝不静默退回全局命名空间。
- [ ] 清理对称：命名空间、SID、令牌、临时 ACE 都要有对应释放路径。
