# DSH × MSYS2 UCRT64 bash（agent preset + 沙箱运行时）

[English](README.md) | 简体中文

本仓库即 **dsh-bash-ucrt64** 插件包：提供 `bash-ucrt64` agent preset（独立的沙箱化 MSYS2 UCRT64 bash executor），并携带在 DSH Windows ACL 沙箱下运行 MSYS2 所需的运行时补丁与构建/部署脚本。

插件遵循 [`docs/dsh-bash-ucrt64-preset-goal.md`](docs/dsh-bash-ucrt64-preset-goal.md)：shell 是可选择的 agent preset，而不是改写宿主 `ctx.shell`。**插件不修改 DSH 源码。**

## 目录结构

| 路径 | 内容 |
| --- | --- |
| 根目录（`package.json`、`index.js`、`presets.js`、`preset-source.js`、`preset-data.js`、`prompt.js`、`msys2-namespace.mjs`、`cordis.patch.yml`、`locale/`、`icon.svg`） | `dsh-bash-ucrt64` 插件包：MSYS2 bash executor、preset 注册与组合、命名空间 provider 和 bundle 行 |
| `patches/msys2-runtime/` | 随插件打包的运行时补丁副本（`0001-…patch`、诊断版 `-dev.patch`）及构建说明 |
| `scripts/` | `smoke-test-ucrt64.sh`、`xmake-msys2-runtime.sh`、`deploy-msys2-runtime.sh`、`msys2_runtime.lua`，以及 `msys2-runtime/`（规范运行时补丁、探针、运行时侧文档、被忽略的构建输出） |
| `xmake.lua` | xmake 任务 `msys2-runtime` |
| `docs/` | 架构目标与完整问题 → 架构 → 迭代记录（中英双版） |
| `docs/history/logs/` | 归档的诊断构建原始 `dsh-diag` 日志，说明见 `docs/history/logs/README.md` |

## 插件工作原理

bundle 的 `cordis.patch.yml` 只插入一个宿主层行 `bash-ucrt64-presets`，用于注册 `bash-ucrt64` agent preset。宿主层保留 shipped `tool-bash` / `tool-pwsh` 默认值；本 bundle 不覆盖它们，也不改动宿主 `ctx.shell`。

- `presets.js`：注入 `agentPresets` 的 Host 插件，读取本机 `@deepseek-ai/dsh-web-app` 的 shipped `presets/standard.patch.yml`（`preset-source.js`），组合定义（`preset-data.js`）并调用 `ctx.agentPresets.register()`。
- `preset-data.js`：把 shipped `standard` 的 `tool-bash` 与 `tool-pwsh` 替换为隔离 `cordis:group`（`bash-ucrt64-shell`，`isolate: { shell: true, terminals: true }`），包含：
  - `bash-ucrt64` executor 行（本包 `index.js`）；
  - harness terminal registry 与 PTY backend 行；
  - 从 shipped `standard` 携带的 `tool-bash` 行（去掉平台 `disabled` 条件）；
  - 一个禁用的 persistent bash 行（保留为可切换附加项，第一版不启用）。
- `index.js`：独立 `LocalBashExecutor` 子类（默认导出），在 preset realm 内提供 `ctx.shell`：
  - 运行 `[bashPath, '-c', command]`；
  - 构建 UCRT64 环境（`MSYSTEM=UCRT64`、`MSYSTEM_PREFIX` / `MINGW_PREFIX`、`CHERE_INVOKING`、`MSYS2_PATH_TYPE`、`GOROOT`，并把 `ucrt64\bin` / `usr\bin` 放在 `PATH` 前面）；
  - 剥离调用方伪造的 `DSH_MSYS2_PRIVATE_NAMESPACE`、`DSH_MSYS_NAMESPACE_HANDLE`、`DSH_MSYS_NAMESPACE_SID`，设置 `GIT_CONFIG_COUNT=0`；
  - `read-only` / `workspace-write` 模式设置 `sandboxPolicy.privateNamespaceProvider` 为 `./msys2-namespace.mjs`，并在 spawn 前校验 patched `msys-2.0.dll`；
  - 通过 `ctx.sandbox.confine()` 包装精确的 bash argv，并报告 runner failure / denial facts；
  - `danger-full-access` 不申请私有命名空间、不校验 patched runtime，直接无约束 spawn；
  - 注册 MSYS2 路径语义及与 DSH 宿主工具边界的 system prompt section。
- `msys2-namespace.mjs`：向 Windows ACL runner 描述每次执行的 capability SID、命名空间 SDDL 与 `DSH_MSYS_*` 环境条目。

第一版范围：仅注册跟随 shipped `standard` 组合的 `bash-ucrt64` preset；`minimal` / `ptc` 变体与 persistent shell 暂未启用。

## 环境要求与配置

- Windows；MSYS2 UCRT64 环境。
- 带有 agent preset API 及 Windows ACL 沙箱支持的 DSH（已验证 `0.3.0-rc.2`）。
- confined（`read-only` / `workspace-write`）会话需要 [`patches/msys2-runtime`](patches/msys2-runtime/README.md) 文档所述的 patched MSYS2 runtime。
- 插件依赖需随包安装（包路径下的 `node_modules` 能解析 `@deepseek-ai/dsh-bash-local`、`@deepseek-ai/dsh-sandbox`、`@deepseek-ai/schemastery` 与 `yaml`）。

在 `cordis.patch.yml` 的 `bash-ucrt64-presets` 行配置本机安装（`bashPath`、`msys2Root`，可选 `expectedRuntimeSha256`、`diagnosticLog`、`promptSection`、`denialSignatureAdditions`）。`bashPath` 必须是绝对路径，shell 可执行文件与 root 指向同一套安装。executor 显式设置 `MSYSTEM_PREFIX` 与 `MINGW_PREFIX`，避免继承值指向另一套 root。

## 运行时补丁、构建与部署脚本

运行时侧（`scripts/msys2-runtime/` 与 `patches/msys2-runtime/`）是针对 `msys2-runtime` 的补丁系列：把每次执行的 capability SID 写入运行时创建对象的 DACL，并在每次 `fork` 的 `CreateProcessW` 之前重新导出命名空间环境。补丁副本同时随插件包分发。

构建工具位于本仓库的 `scripts/` 与 `xmake.lua`：

- `scripts/xmake-msys2-runtime.sh` 固定 UCRT64 环境并执行 `xmake msys2-runtime`（任务主体在 `scripts/msys2_runtime.lua`），重建 MSYS2 recipe、复制 `scripts/msys2-runtime/` 的维护补丁、改写官方 PKGBUILD 的补丁列表与校验和并构建 `msys2-runtime` 包。
- `scripts/deploy-msys2-runtime.sh` 把构建产物部署到隔离 MSYS2 root，带备份与 SHA-256 校验。
- `scripts/msys2-runtime/check-fork-pid.pl` 与 `object_namespace_probe.cpp` 是运行时回归探针；运行时侧文档在 `scripts/msys2-runtime/docs/`。

在普通 MSYS2 UCRT64 shell 中执行：

```bash
bash scripts/xmake-msys2-runtime.sh --check   # 只检查工具链
bash scripts/xmake-msys2-runtime.sh           # 构建包
bash scripts/deploy-msys2-runtime.sh          # 部署到 DSH_MSYS2_RUNTIME_ROOT
```

设置 `DSH_RUNTIME_PATCH_VARIANT=dev` 可构建诊断版 `-dev` 补丁。构建与部署脚本写入 `scripts/msys2-runtime/build/`，该目录已被 git 忽略。

## 快速开始

1. **构建并部署 patched runtime** 到隔离 MSYS2 root（使用上述脚本，或直接用 `scripts/msys2-runtime/0001-dsh-private-object-namespace.patch` 对 `msys2-runtime` 3.6.12 的 commit `50c44b7c03c8a3298dc838b8768973e2020b9ed6` 打补丁构建）。
2. **安装本插件包**到 DSH profile，新建会话并选择 `bash-ucrt64` agent preset。该 preset 的 executor 会在受限调用中自动设置 `privateNamespaceProvider`。
3. **在使用 `bash-ucrt64` preset 的受限会话中验证**：运行 `scripts/smoke-test-ucrt64.sh` 与 fork/git 检查：

   ```bash
   perl scripts/msys2-runtime/check-fork-pid.pl
   git init -q r1 && git -C r1 -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m init
   git ls-remote r1
   git clone r1 c1
   ```

## 已执行的验证

### Fresh-environment smoke test

在选择了 `bash-ucrt64` preset 的 DSH 会话中，用其 `bash` 工具运行 `scripts/smoke-test-ucrt64.sh`。它检查当前 MSYS2 root、UCRT64 选择、私有命名空间 marker、继承的 handle 与 capability SID（按需）、显式子 Bash（直接 `fork` 检查）、子 Bash 启动、原生 Windows 子进程，以及安装时的 Node/npm，外加提供写模式时的会话工作区写入边界。缺少 Node/npm 报告为 `SKIP`，不是 Bash 失败。

```bash
source scripts/smoke-test-ucrt64.sh \
  /path/to/msys2-root restricted /path/to/workspace workspace-write
```

参数为 `<root> <mode> [workspace] [write-mode]`。`write-mode` 为 `workspace-write`（内部必须成功、外部必须拒绝）、`read-only`（两者都拒绝）、`full-access`（两者都允许）或 `any`（仅报告，默认）。

### 单元测试

```bash
npm test
```

测试覆盖 UCRT64 环境构建、伪造命名空间变量剥离、策略/provider 选择、fail-closed runtime 校验、受限与 full-access 执行的 argv/env、prompt 注册、shipped preset 解析、preset 组合与注册/反注册行为。

## MSYS2 运行时要求

受限模式使用私有 Windows 对象命名空间。DSH Windows ACL runner 加载本插件的 `msys2-namespace.mjs` provider，描述随机 capability SID、命名空间 SDDL 与子进程环境；runner 为每条命令生成一个命名空间，把该 SID 加入受限令牌并把命名空间根句柄交给子进程。MSYS2 runtime 必须用 `scripts/msys2-runtime/0001-dsh-private-object-namespace.patch` 构建（随插件分发的副本在 `patches/msys2-runtime/`）；patched runtime 使用该句柄承载 Cygwin/MSYS 共享对象目录。未打补丁的 runtime 忽略环境 marker，会尝试在 `\BaseNamedObjects` 创建条目，在 `read-only` 或 `workspace-write` 下失败。运行时的补丁 marker（或配置的 `expectedRuntimeSha256`）校验失败时，executor 在 spawn 前 fail closed。

`danger-full-access` 绕过 ACL runner 与私有命名空间，使用系统 MSYS2 runtime。

## 已验证环境

| 项 | 值 |
| --- | --- |
| 宿主机 | Windows 10 Pro for Workstations，build 26100.4652，x64 |
| DSH | 0.2.3-alpha.4 已端到端验证沙箱 provider；核心 seam 已移植到 0.3.0-rc.1/0.3.0-rc.2 工具链 |
| 沙箱 | `WRITE_RESTRICTED`、Low 完整性、私有对象命名空间 |
| 运行时 | `msys2-runtime-3.6.12-1`，`msys-2.0.dll` `3.6.12-50c44b7c…` |
| git | 沙箱根内 `2.56.1-1` |

完整分析见 `docs/dsh-bash-ucrt64-discussion.zh.md`：七步迭代记录（含实际命令、日志原文与验证输出），以及把每条引用对应到 `docs/history/logs/` 文件的证据索引。

## 已知限制

- 第一版仅注册跟随 shipped `standard` 组合的 `bash-ucrt64` preset；`minimal` / `ptc` 与 persistent terminal 工具属于后续工作。
- 宿主与 shipped Web agent presets 仍暴露 Windows 原生（PowerShell）shell 工具；使用 MSYS2 bash 请选择 `bash-ucrt64` preset。一个会话同一时间只应使用一种 shell preset。
- MSYS2 路径语义（`/d/...`、`/tmp` = `<msys2Root>\tmp`）仅适用于 MSYS2 工具；DSH 自带的 `read` / `grep` / `glob` / `edit` 只接受 Windows 原生路径或工作区相对路径。
- 0.3.0-rc.1 的核心移植通过类型检查与 provider 单测；本仓库脚本的运行时构建移植尚未端到端验证。
- Git for Windows 自带同类 runtime，在受限令牌下故障相同；需要把同一补丁 rebase 到它的 `msys-2.0.dll` 源码。沙箱扩展点与 runtime 无关。
- `docs/history/logs/` 中的日志是原始数据，包含本地路径与进程 ID。
