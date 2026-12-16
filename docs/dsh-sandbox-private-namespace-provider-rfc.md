# RFC：沙箱私有命名空间的 Provider 扩展点

| 项 | 值 |
| --- | --- |
| 状态 | Implemented & verified end-to-end（2026-12-13，见 §13） |
| 日期 | 2026-12-13 |
| 范围 | `@deepseek-ai/dsh-sandbox-windows-acl`、`@deepseek-ai/dsh-sandbox-local`、`@deepseek-ai/dsh-sandbox`、插件 `bash-ucrt64` |
| 实现补丁 | [patches/dsh-core/0001-dsh-provider-seam.patch](../patches/dsh-core/0001-dsh-provider-seam.patch) |
| 关联 | [补丁代码分析](../scripts/msys2-runtime/docs/msys2-private-namespace-code-analysis.md)、[DSH 侧适配](../scripts/msys2-runtime/docs/msys2-private-namespace-dsh-side.md)、[过程记录](../scripts/msys2-runtime/docs/msys2-private-namespace-fixes.md) |

---

## 1. 摘要

目前 MSYS2 私有对象命名空间的支持是**改在 DSH 核心包里的**：`sandbox-windows-acl` 新增 `msys-namespace.ts` 并在 `init/spawn/dispose` 里内联调用，`sandbox-local` 负责把策略字段翻成 runner 参数。相对上游，工作区改动为 **14 个文件（+260/−16）+ 2 个新文件**，分布在 4 个包。

本 RFC 提议：**核心只保留一个 `PrivateNamespaceProvider` 接口和一处参数透传（约 70 行），把 MSYS2 专属逻辑整体搬进插件包**；核心默认不启用，行为与现在完全一致。目标是把 DSH 升级时的冲突面从 4 个包 / 16 个文件降到 3 个文件 / 约 70 行，且这些改动是**通用接口**而非 MSYS2 逻辑。

---

## 2. 动机

| 问题 | 现状 | 影响 |
| --- | --- | --- |
| 升级 DSH 需手工重放 | 16 个文件，其中 `sandbox-windows-acl/src/index.ts`（+89）、`ffi.ts`（+62）、`msys-namespace.ts`（新 176 行） | 每次合上游都可能与安全修复冲突 |
| MSYS2 逻辑散落核心 | 命名空间、SID、环境注入、句柄传递都在核心包 | 非 MSYS2 用户也背这部分维护成本 |
| 插件无法介入 | runner 是独立进程，插件在主进程 | 插件只能做 argv/env 层，触及不到令牌与句柄 |

**非目标：** 不改变运行时补丁（`msys-2.0.dll`）；不改变现有安全语义（随机能力 SID、两轮检查、fail closed）；不引入用户可配置的 provider。

---

## 3. 现状（基线）

### 3.1 侵入清单

| 包 | 文件 | 行数 | 内容 |
| --- | --- | --- | --- |
| `sandbox-windows-acl` | `src/msys-namespace.ts`（新） | 176 | 随机 SID、boundary、SDDL、`CreatePrivateNamespaceW`、可继承副本 |
| | `src/index.ts` | +89 | `AclSandboxOptions.msys2PrivateNamespace`、init 创建、spawn 注入 env + `additionalHandles`、dispose 销毁 |
| | `src/token.ts` | +6 | `setTokenDefaultDaclGrant()` |
| | `src/runner.ts` | +16 | `--msys2-private-namespace` 解析与转发 |
| | `src/ffi.ts` / `src/win32-abi.ts` | +64 | 命名空间/边界/SDDL/SID 相关绑定与常量 |
| `sandbox-local` | `src/index.ts` | +3 | `policy.privateObjectNamespace → --msys2-private-namespace` |
| `sandbox` | `src/index.ts` | +6 | 策略类型字段 `privateObjectNamespace?: boolean` |
| `win32-process` | `src/process.ts` | +20 | `additionalHandles`（handle list）——**通用能力** |

### 3.2 运行时流程（现状）

```text
sandbox-local (主进程)
  └─ node <sandbox-windows-acl>/runner.js --mode … [--msys2-private-namespace] -- <cmd>
       └─ AclSandbox.init()
            ├─ grantWrite(workspace / temp)
            ├─ createMsysPrivateNamespace()        ← 核心包内联
            ├─ createRestrictedToken(…, [ns.sid])  ← 能力 SID 进 restricting 列表
            ├─ restrictTokenIntegrity(Low)
            └─ setTokenDefaultDaclGrant(…)
       └─ AclSandbox.spawn()
            ├─ SetEnvironmentVariableW(DSH_*) + finally 还原
            └─ spawnSandboxedInherited(…, additionalHandles: [ns.inheritedHandle])
```

关键约束（决定了"纯插件"不可行）：

1. runner 是独立进程，插件无法修改其代码；
2. 能力 SID 必须在 `CreateRestrictedToken` 时进入 restricting 列表；
3. 命名空间句柄必须经 `CreateProcess` 的 handle list 传给子进程；
4. `internals.windowsAclRunnerEntry` 是测试缝，不是公开配置。

---

## 4. 设计

### 4.1 接口

`@deepseek-ai/dsh-sandbox-windows-acl` 新增最小接口，**不含任何 MSYS2 概念**：

```ts
/** A private object namespace owned by one confined process tree. */
export interface PrivateNamespace {
  /** Random restricting SID granted access to the namespace root. */
  readonly sid: NativePtr
  /** Handles that must be inherited by the confined child. */
  readonly handles: readonly NativePtr[]
  /** Environment entries injected into the confined child (and restored after spawn). */
  readonly environment: readonly (readonly [name: string, value: string])[]
}

/** Supplies a private object namespace for one sandbox instance. */
export interface PrivateNamespaceProvider {
  /** Contract version; core rejects unknown majors. */
  readonly contractVersion: 1
  /** Create the namespace. Throwing aborts init (fail closed). */
  create(api: Win32Bindings, token: NativePtr, logonSid: NativePtr): PrivateNamespace
  /** Release everything create() allocated. Called once, after the child exited. */
  destroy(api: Win32Bindings, namespace: PrivateNamespace): void
}
```

设计说明：

- **接口只描述"命名空间 + 环境 + 句柄"三件事**，不暴露令牌构造细节；核心仍负责把 `sid` 放进 restricting 列表。
- **所有权清晰**：`create()` 产生的所有原生资源由 `destroy()` 释放；核心只在本进程内使用 `handles`，**不关闭**它们，避免双重释放。
- **`handles` 而非单个句柄**：留给未来"额外句柄"（如用于 IPC 的共享内存）而不改接口。

### 4.2 核心改动

```ts
export interface AclSandboxOptions {
  // …现有字段…
  /** Optional private object namespace provider; undefined = current behavior. */
  privateNamespace?: PrivateNamespaceProvider
}
```

三处调用点：

```ts
// init()
if (this.privateNamespace) {
  if (this.privateNamespace.contractVersion !== 1) throw new Error('unsupported privateNamespace contract')
  this.namespace = this.privateNamespace.create(api, currentToken, logonSid)
  additionalSids = [this.namespace.sid]
}
restrictedToken = createRestrictedToken(api, currentToken, logonSid, writeSids, { world }, mode, additionalSids)

// spawn()
const extraHandles = this.namespace?.handles ?? []
const extraEnv = this.namespace?.environment ?? []
// 与现有 DSH_* 注入同路径：写入 → spawn → finally 还原

// dispose()
if (this.namespace) this.privateNamespace.destroy(api, this.namespace)
```

`msys2PrivateNamespace?: boolean` 字段删除（由 provider 是否存在取代）。

### 4.3 runner 参数

```text
node runner.js --workspace <path> --temp <path> --mode <mode> \
  [--private-namespace-provider <specifier>] -- <argv…>
```

- `specifier` 是 ESM 模块标识：裸包名（从 runner 入口解析）或 `file://` URL；
- runner 在 `AclSandbox` 构造前 `await import()`，取默认导出或 `provider` 命名导出；
- 解析/加载失败 → 退出码非 0，不启动子进程（fail closed）；
- 未传该参数 → 行为与现在完全一致（provider 为 `undefined`）。

### 4.4 策略字段

`packages/sandbox/sandbox/src/index.ts`：

```ts
export interface SandboxPolicy {
  // …
  /** Optional module specifier resolved by the runner to a PrivateNamespaceProvider. */
  privateNamespaceProvider?: string
}
```

`sandbox-local` 透传：

```ts
const namespaceArgs = policy.privateNamespaceProvider === undefined
  ? []
  : ['--private-namespace-provider', policy.privateNamespaceProvider]
```

插件（`bash-ucrt64`）在 `resolve()` 里设置：

```ts
sandboxPolicy = { ...spec.sandboxPolicy, privateNamespaceProvider: '@dsh/msys2-private-namespace' }
```

保留原来的 `privateObjectNamespace?: boolean` 一个版本作为兼容糖（内部映射为默认 provider 名），随后删除。

### 4.5 生命周期与错误语义

| 阶段 | 成功 | 失败 |
| --- | --- | --- |
| 加载 provider | 得到对象 | runner 退出非 0，stderr 带模块名与错误 |
| `create` | 返回命名空间 | 抛出 → init 失败，已授予的 ACE 回滚 |
| 子进程 spawn | 正常 | 与现状一致（沿用现有错误路径） |
| `destroy` | 释放 | 记录错误、不掩盖子进程退出码 |
| 多次 init | 抛错（沿用现状） | — |

---

## 5. 时序

```mermaid
sequenceDiagram
  participant P as bash-ucrt64 插件
  participant L as sandbox-local
  participant R as runner 进程
  participant C as 核心 AclSandbox
  participant N as Provider 插件模块
  participant W as msys-2.0.dll
  P->>L: sandboxPolicy.privateNamespaceProvider = '@dsh/msys2-private-namespace'
  L->>R: node runner.js --private-namespace-provider <spec> -- bash -c …
  R->>N: await import(spec)
  R->>C: new AclSandbox({ …, privateNamespace: provider })
  C->>N: create(api, token, logonSid)
  N-->>C: { sid, handles, environment }
  C->>C: createRestrictedToken([…, sid])
  C->>W: spawn(bash, env=DSH_*, handles=[ns])
  W-->>C: exit
  C->>N: destroy(api, ns)
```

---

## 6. 备选方案

| 方案 | 描述 | 否决理由 |
| --- | --- | --- |
| A. 维持现状 | 4 包 fork | 每次升级重放 16 个文件，MSYS2 逻辑与上游安全修复相互污染 |
| B. 纯插件替换 `SandboxProvider` | 插件重新实现整个 sandbox-local | 需重写策略解析、ACE 授予、denial 分类、temp 管理（≈1500 行），与上游重复且易漂移 |
| C. 插件自带 runner | 覆盖 `internals.windowsAclRunnerEntry` | 非公开契约；且必须复制 `AclSandbox.init/spawn`，等价于 fork |
| **D. Provider 扩展点（本 RFC）** | 核心 ~70 行接口，逻辑进插件 | — |

---

## 7. 迁移映射

| 现状位置 | 目标位置 | 备注 |
| --- | --- | --- |
| `sandbox-windows-acl/src/msys-namespace.ts` | 插件包 `src/provider.ts` | 逻辑整体搬移，导出 `PrivateNamespaceProvider` 实现 |
| `src/index.ts` 的创建/销毁/注入 | 核心三处调用点（4.2） | 核心不再出现 `DSH_MSYS_*` 字样 |
| `src/runner.ts` 的 `--msys2-private-namespace` | `--private-namespace-provider` | 旧参数保留一个版本，打印弃用警告 |
| `src/token.ts` 的 `setTokenDefaultDaclGrant` | 插件包 `src/token-dacl.ts` | 通用 Win32 辅助，放插件更合适 |
| `src/ffi.ts` / `src/win32-abi.ts` 命名空间绑定 | 插件包自带一份绑定 | 或后续单独上游为公共 FFI |
| `win32-process` 的 `additionalHandles` | 保持核心（单独上游） | 通用能力，与 MSYS2 无关 |
| `sandbox` / `sandbox-local` 的策略字段与透传 | 保留（改为 provider 字段） | 约 9 行 |
| `bash-ucrt64` 的 `privateObjectNamespace` | 改为 `privateNamespaceProvider` | 插件侧一行 |

---

## 8. 实施阶段

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| 1 | 核心接口 + options + 三处调用点 + 单测（fake provider） | 现有测试全绿；未传 provider 行为不变 |
| 2 | runner `--private-namespace-provider` + 加载失败用例 | 参数缺失/非法时退出非 0，子进程不启动 |
| 3 | 插件包骨架 + 迁移 `msys-namespace.ts` 与其测试 | 单测通过；`CreatePrivateNamespaceW` 失败路径覆盖 |
| 4 | 接线：`sandbox` 策略字段、`sandbox-local` 透传、`bash-ucrt64` 设置 | `local.spec.ts` 断言新参数 |
| 5 | 删除核心内联逻辑与旧字段 | 核心 grep 不到 `DSH_MSYS_` |
| 6 | 端到端回归 | 测试提示词（fork / exec / 命令替换 / 管道 / 写边界）+ 完整 smoke |

---

## 9. 测试策略

- **核心**：注入 fake provider，断言 `create` 只调用一次、`sid` 进入 restricting 列表（通过 mock 的 `createRestrictedToken` 入参）、`environment`/`handles` 被传给 spawn、`destroy` 在 dispose 调用；未传 provider 时一切保持现状。
- **Provider**：迁移现有 `msys-namespace.spec.ts`，覆盖 SID 生成、boundary、SDDL、句柄复制失败、清理路径。
- **runner**：参数解析、模块解析失败、`contractVersion` 不匹配。
- **集成**：目标会话测试提示词 + `smoke-test-ucrt64.sh`（含命令替换、管道、写边界）。

---

## 10. 安全考量

| 项 | 约定 |
| --- | --- |
| Provider 来源 | 由插件/profile 配置传入，**不接受用户输入**；策略字段不来自命令内容 |
| 能力 SID | 每次执行随机；不得复用、不得固定 |
| 令牌 | 核心只把 `sid` 放进 restricting 列表，不修改其余身份；provider 不得要求放宽 |
| 环境注入 | 由核心统一写入并还原；provider 只提供键值，不直接改 `process.env` |
| 失败语义 | 加载/创建失败一律 fail closed，不回退共享命名空间 |
| 资源所有权 | `destroy` 是唯一释放点；核心不关闭 provider 返回的句柄 |

---

## 11. 开放问题

1. **provider 的模块解析基准**：从 runner 入口解析（`import.meta.url`）还是从 cwd？建议前者，并在错误信息里打印解析到的绝对路径。
2. **是否需要多个 provider 并存**（例如未来 Linux 用不同实现）：接口已按"一个实例一个 provider"设计，多实例天然支持。
3. **`win32-process.additionalHandles` 是否随本 RFC 一起上游**：建议拆成独立 PR，避免与 MSYS2 语义耦合。
4. **旧字段兼容期**：`privateObjectNamespace` 保留一个 minor 版本，之后删除；需要更新插件与测试。

---

## 12. 参考

- [沙箱项目 README](../README.zh.md)
- [补丁代码分析](../scripts/msys2-runtime/docs/msys2-private-namespace-code-analysis.md)
- [DSH 侧适配](../scripts/msys2-runtime/docs/msys2-private-namespace-dsh-side.md)
- `packages/sandbox/sandbox-windows-acl/src/{index.ts,runner.ts,token.ts}`
- `packages/sandbox/sandbox-local/src/index.ts`（`windowsAclRunnerArgv`）

## 13. 实现记录（2026-12-13）

已按方案 D 在 `vendor/deepseek-harness` 落地（commit `201081d1`），与草案的差异如下。

### 13.1 接口：`describe()` 取代 `create()`

草案让 provider 自己创建命名空间并返回句柄。实现中发现插件侧的模块无法方便地持有原生分配（它不依赖沙箱包的 FFI 助手），于是把**机制留在核心、策略交给 provider**：

```ts
export interface PrivateNamespaceProvider {
  readonly contractVersion: 1
  describe(input: { logonSid: NativePtr; userSidText: string }): PrivateNamespaceSpec
}

export interface PrivateNamespaceSpec {
  capabilitySid: string   // S-1-5-21-…-随机 RID
  sddl: string            // 命名空间对象 SDDL
  environment: readonly (readonly [name: string, value: string])[]  // 支持 {handle} 占位
}
```

核心的 `createPrivateNamespace()` 负责 SID 转换、boundary、`CreatePrivateNamespaceW`、可继承副本与 `{handle}` 展开，并持有全部释放责任（`PrivateNamespace.destroy()`）。provider 因此是纯字符串策略，**零原生依赖**。

### 13.2 provider 的位置：插件文件，而不是新工作区包

实现没有新增 `packages/sandbox/*` 包（那会引入 workspace 注册、tsconfig 聚合与发布配置），而是把 provider 放进插件包 `packages/bash-ucrt64/msys2-namespace.mjs`：

- 插件 `resolve()` 把它以 `file://` URL 写入 `sandboxPolicy.privateNamespaceProvider`；
- runner `--private-namespace-provider` 动态 `import()`；
- 插件 `package.json` 的 `files`/`exports` 已包含该模块。

核心包因此不再出现 `DSH_MSYS_*` 或“MSYS2”字样，只保留通用的 `PrivateNamespaceProvider` 契约。

### 13.3 与草案一致的其余部分

| 项 | 落地情况 |
| --- | --- |
| `AclSandboxOptions.privateNamespace` | 已实现，默认 `undefined` 时行为不变 |
| restricting 列表追加 capability SID | 已实现（`createRestrictedToken(..., [ns.sid])`） |
| spawn 注入 environment + handles | 已实现（set → spawn → `finally` 还原） |
| `destroy()` 所有权 | 已实现；核心不再关闭 provider 句柄 |
| 旧字段 `privateObjectNamespace` | 已删除（本仓库内无外部消费者） |
| `contractVersion` 校验 | runner 与 `createPrivateNamespace()` 双重校验 |

### 13.4 验证

| 检查 | 结果 |
| --- | --- |
| `tsc -b`（sandbox / sandbox-local / sandbox-windows-acl） | 通过 |
| 插件 `node --test`（含 `msys2-namespace.test.js`） | 4 个 provider 测试通过 |
| 编译产物冒烟（`lib/types/private-namespace.js`） | 通过：SID → boundary → namespace → destroy 顺序与 `{handle}` 展开正确 |
| `pnpm exec tsdown`（产物打包） | 通过：`lib/runner.js` 含 `--private-namespace-provider`，`lib/index.js` 含 `PrivateNamespace`，`lib/types/private-namespace.js` 已生成 |
| 运行 vitest | 受沙箱限制（vite 启动时 `spawn EPERM`），需在普通终端跑 |

**端到端（2026-12-13 02:11，目标 `dsh-bash-ucrt64` 会话）：**

```text
marker=1 handle=0x2dc sid=S-1-5-21-…-1228979184   ← 随机 RID，来自插件 provider
child-ok  fork rc=0
exec-ok   exec rc=0
cmdsub=sub-ok
pipe-ok
smoke: 0 failure(s), 1 skipped（npm 未安装）
```

同一个探针在构建前后对比：构建前 runner 报 `does not export a provider`（插件只导出具名成员），补上 `export const provider = { contractVersion, describe }` 后通过；runner 同时改为接受"模块自身即 provider"的第三种形态。

### 13.5 后续

- ~~需要 `pnpm run build:artifacts` 让 `lib/` 反映新代码~~：已执行 `tsdown` 并核验产物；桌面应用重启后可用新 runner。
- 端到端验证：在 `dsh-bash-ucrt64` 会话跑测试提示词与 `smoke-test-ucrt64.sh`，确认 fork / exec / 命令替换 / 管道仍通过，且 `DSH_MSYS_NAMESPACE_SID` 来自插件 provider。
- 若上游接受该接口，可把 `packages/bash-ucrt64/msys2-namespace.mjs` 独立成 npm 包；接口本身保持不变。
