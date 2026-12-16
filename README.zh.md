# DSH × MSYS2 UCRT64 bash（agent preset + 沙箱运行时）

[English](README.md) | 简体中文

本仓库即 **dsh-bash-ucrt64** 插件包：提供 `bash-ucrt64` agent preset（独立的沙箱化 MSYS2 UCRT64 bash executor）、active DSH core provider 扩展点补丁，以及在 DSH Windows ACL 沙箱下运行 MSYS2 所需的运行时补丁与构建/部署脚本。

插件遵循 [`docs/dsh-bash-ucrt64-preset-goal.md`](docs/dsh-bash-ucrt64-preset-goal.md)：shell 是可选择的 agent preset，而不是改写宿主 `ctx.shell`。插件架构本身不依赖修改 DSH 源码，但受限执行需要在 DSH 构建上应用本仓库 [`patches/dsh-core/`](patches/dsh-core/README.md) 维护的 active DSH core provider 扩展点补丁；官方未打补丁的 `0.3.0-rc.2` 不包含它。该 DSH 补丁是当前运行时交付的一部分（见[当前架构](#当前架构)）。

## 当前架构

1. **preset 注册与设置宿主行（宿主层）**：`cordis.patch.yml` 插入 `bash-ucrt64-presets` 和一个空的裸包名行 `bash-ucrt64-client-host`（`host.js`）。后者让 DSH 能发现本包的浏览器端代码，同时不在宿主层挂载 executor。`presets.js` 注入 `agentPresets`，从本机 `@deepseek-ai/dsh-web-app` 读取 shipped `standard` preset，组合定义并调用 `ctx.agentPresets.register()`。宿主层 `tool-bash` / `tool-pwsh` 行与宿主 `ctx.shell` 保持不变。
2. **preset realm**：`preset-data.js` 把 shipped shell 行替换为隔离组 `bash-ucrt64-shell`（`isolate: { shell: true, terminals: true }`），其中包含本包 executor（`index.js`）、harness terminal registry 与 PTY 行、shipped `tool-bash` 行以及一个禁用的 persistent bash 行。
3. **executor 与沙箱边界**：`index.js` 在 realm 内提供 `ctx.shell`，运行 `[bashPath, '-c', command]`；构建 UCRT64 子进程环境并剥离伪造的 `DSH_MSYS*` 变量。`read-only` / `workspace-write` 模式下先校验 patched runtime，再设置 `sandboxPolicy.privateNamespaceProvider`，然后调用 `ctx.sandbox.confine()`。`msys2-namespace.mjs` 向 Windows ACL runner 描述每次执行的 capability SID、命名空间 SDDL 与子进程环境。`danger-full-access` 不申请私有命名空间，直接无约束执行。
4. **运行时侧**：`scripts/msys2-runtime/` 构建 patched `msys-2.0.dll`，它消费私有命名空间 handle/SID，并在 fork 前重新导出命名空间环境；插件包在 `patches/msys2-runtime/` 携带补丁副本。
5. **DSH core 侧**：`patches/dsh-core/0001-dsh-provider-seam.patch` 是 active DSH core 补丁，为 Windows ACL 沙箱和 runner 增加通用的 `privateNamespaceProvider` 扩展点。它是运行时交付的一部分，需要应用到用于运行受限会话的 DSH 构建；插件架构本身仍不修改 DSH 源码，详见 [`patches/dsh-core/README.md`](patches/dsh-core/README.md)。

### 当前兼容性状态（2026-12-17）

- 插件架构不需要修改 DSH 源码：在官方安装的 DSH `0.3.0-rc.2` 上，preset 注册本身成功（选择 `bash-ucrt64` 的会话会获得该 preset 和 `bash-ucrt64:environment` 系统提示段），设置页也通过 bundle 的浏览器端注册。
- `danger-full-access` 下 MSYS2 bash 配合 patched runtime 可以正常工作。
- confined（`read-only` / `workspace-write`）需要 DSH core provider 扩展点补丁和 MSYS2 runtime 补丁。active DSH core 补丁是 `patches/dsh-core/0001-dsh-provider-seam.patch`（已移植到 `0.3.0-rc.1`，并可干净应用到 `0.3.0-rc.2` 对应文件）；请将其应用到用于受限会话的 DSH 构建。
- 官方 stock DSH `0.3.0-rc.2` 不包含该补丁，因此受限执行报 `couldn't create signal pipe, Win32 error 5`。这是 stock 构建缺少运行时补丁；请将 active DSH core 补丁应用到 DSH 构建。
- 在应用 provider 扩展点补丁的 DSH 构建上完成受限模式的端到端验收仍是待办。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| 根目录（`package.json`、`host.js`、`index.js`、`presets.js`、`preset-source.js`、`preset-data.js`、`client.js`、`prompt.js`、`msys2-namespace.mjs`、`cordis.patch.yml`、`locale/`、`icon.svg`） | `dsh-bash-ucrt64` 插件包：MSYS2 bash executor、preset 注册与组合、命名空间 provider、设置页面和 bundle 行 |
| `patches/msys2-runtime/` | 随插件打包的运行时补丁副本（`0001-…patch`、诊断版 `-dev.patch`）及构建说明 |
| `patches/dsh-core/` | active DSH core provider 扩展点补丁（`0001-dsh-provider-seam.patch`）及应用说明 |
| `scripts/` | `smoke-test-ucrt64.sh`、`xmake-msys2-runtime.sh`、`deploy-msys2-runtime.sh`、`msys2_runtime.lua`，以及 `msys2-runtime/`（规范运行时补丁、探针、运行时侧文档、被忽略的构建输出） |
| `xmake.lua` | xmake 任务 `msys2-runtime` |
| `docs/` | 架构目标、DSH core provider 扩展点 RFC/移植记录，以及完整问题 → 架构 → 迭代记录（中英双版） |
| `docs/history/logs/` | 诊断构建的原始 `dsh-diag` 日志，说明见 `docs/history/logs/README.md` |

## 插件工作原理

bundle 的 `cordis.patch.yml` 插入两个宿主层行：`bash-ucrt64-presets` 用于注册 `bash-ucrt64` agent preset；空的裸包名行 `bash-ucrt64-client-host`（`host.js`）用于让 DSH 发现本包的浏览器端代码。宿主层保留 shipped `tool-bash` / `tool-pwsh` 默认值；本 bundle 不覆盖它们，也不改动宿主 `ctx.shell`。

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
- 带有 agent preset API 及 Windows ACL 沙箱支持的 DSH（preset 注册已在 `0.3.0-rc.2` 验证）。
- confined（`read-only` / `workspace-write`）执行还要求 DSH 沙箱核心包含 provider 扩展点：将 active DSH core 补丁 [`patches/dsh-core/0001-dsh-provider-seam.patch`](patches/dsh-core/README.md) 应用到 DSH 构建。官方 `0.3.0-rc.2` 不包含该补丁；`danger-full-access` 不需要该扩展点，但会失去文件沙箱。
- confined（`read-only` / `workspace-write`）会话需要 [`patches/msys2-runtime`](patches/msys2-runtime/README.md) 文档所述的 patched MSYS2 runtime。
- 插件依赖需随包安装（包路径下的 `node_modules` 能解析 `@deepseek-ai/dsh-bash-local`、`@deepseek-ai/dsh-sandbox`、`@deepseek-ai/schemastery` 与 `yaml`）。

在 `cordis.patch.yml` 的 `bash-ucrt64-presets` 行配置本机安装（`bashPath`、`msys2Root`，可选 `expectedRuntimeSha256`、`diagnosticLog`、`promptSection`、`denialSignatureAdditions`）。`bashPath` 必须是绝对路径，shell 可执行文件与 root 指向同一套安装。executor 显式设置 `MSYSTEM_PREFIX` 与 `MINGW_PREFIX`，避免继承值指向另一套 root。bundle 内置默认值为常见的 `C:\msys64` / `C:\msys64\usr\bin\bash.exe`；使用其他 MSYS2 root（例如隔离的 patched runtime）时，在 profile patch 行中覆盖这两个值。

也可以直接在 DSH 中修改 `bashPath` 与 `msys2Root`：打开 **设置 → MSYS2 UCRT64 Bash**。同一页面也可从 **Plugins → dsh-bash-ucrt64** 下的 `bash-ucrt64-client-host` 行进入。保存后会写入 `bash-ucrt64-presets` 行的 profile override，并为新建会话重新注册 preset；已有会话保持创建时的 preset revision。其余字段目前仍需通过 YAML 配置。

## 运行时补丁、构建与部署脚本

运行时侧（`scripts/msys2-runtime/` 与 `patches/msys2-runtime/`）是针对 `msys2-runtime` 的补丁系列：把每次执行的 capability SID 写入运行时创建对象的 DACL，并在每次 `fork` 的 `CreateProcessW` 之前重新导出命名空间环境。补丁副本同时随插件包分发。

构建工具位于本仓库的 `scripts/` 与 `xmake.lua`：

- `scripts/xmake-msys2-runtime.sh` 固定 UCRT64 环境并执行 `xmake msys2-runtime`（任务主体在 `scripts/msys2_runtime.lua`），重建 MSYS2 recipe、复制 `scripts/msys2-runtime/` 的维护补丁、改写官方 PKGBUILD 的补丁列表与校验和、把 Cygwin 源码 URL 切换为 GitHub 镜像，并构建 `msys2-runtime` 包。
- `scripts/deploy-msys2-runtime.sh` 把构建产物部署到隔离 MSYS2 root，带备份与 SHA-256 校验。
- `scripts/msys2-runtime/check-fork-pid.pl` 与 `object_namespace_probe.cpp` 是运行时回归探针；运行时侧文档在 `scripts/msys2-runtime/docs/`。

### 构建前提

请在普通 MSYS2 **UCRT64** Bash（`MSYSTEM=UCRT64`）中运行；脚本会拒绝其他 shell。UCRT64 环境需要：

- `PATH` 上可用的 `xmake`（通常在 `<msys2Root>/ucrt64/bin/xmake`）；
- `git`、`make`、`patch`、`pacman`、`makepkg` 与 `cygpath`；
- `--check` 会检查的 MSYS2 PKGBUILD 依赖：`autotools`、`cocom`、`docbook-xsl`、`gcc`、`gettext-devel`、`git`、`libiconv-devel`、`libzstd-devel`、`mingw-w64-cross-crt`、`mingw-w64-cross-gcc`、`mingw-w64-cross-zlib`、`perl`、`xmlto` 与 `zlib-devel`；
- 访问 GitHub 以获取锁定版本的 `MSYS2-packages` checkout。

脚本不会注入默认代理。可通过标准的 `http_proxy`、`https_proxy`、`all_proxy`、`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 与 `no_proxy`/`NO_PROXY` 环境变量配置，也可使用 wrapper 参数（参数覆盖环境变量）：`--proxy <url>`、`--http-proxy <url>`、`--https-proxy <url>`、`--all-proxy <url>` 与 `--no-proxy <list>`。`--proxy` 会为未单独指定的三种代理变量统一赋值。`--check` 会在构建前报告缺失的工具或包。

在普通 MSYS2 UCRT64 shell 中执行：

```bash
bash scripts/xmake-msys2-runtime.sh --check   # 只检查工具链
bash scripts/xmake-msys2-runtime.sh           # 构建包
bash scripts/deploy-msys2-runtime.sh --root /path/to/isolated-msys2-root
# 或设置 DSH_MSYS2_RUNTIME_ROOT 后省略 --root
```

构建参数也可以代替环境变量（参数优先）：

```bash
# 用自定义构建目录和诊断补丁执行检查
bash scripts/xmake-msys2-runtime.sh \
  --build-root /tmp/dsh-runtime-build \
  --variant dev --check

# 为构建配置代理
bash scripts/xmake-msys2-runtime.sh \
  --proxy http://proxy.example:3128 --no-proxy "*.internal,.corp" \
  --build-root /tmp/dsh-runtime-build --check

# 构建并部署到隔离 root
bash scripts/xmake-msys2-runtime.sh \
  --build-root /tmp/dsh-runtime-build \
  --runtime-root /path/to/isolated-msys2-root --install

# 单独部署（示例为 dry-run）
bash scripts/deploy-msys2-runtime.sh \
  --build-root /tmp/dsh-runtime-build \
  --root /path/to/isolated-msys2-root --dry-run
```

运行 `bash scripts/xmake-msys2-runtime.sh --help` 可查看 wrapper 用法；`--` 之后及未识别的参数会传给 `xmake msys2-runtime`。

设置 `DSH_RUNTIME_PATCH_VARIANT=dev` 可构建诊断版 `-dev` 补丁。`--root` 与 `DSH_MSYS2_RUNTIME_ROOT` 二选一，必须提供其一。构建输出和临时文件位于 `scripts/msys2-runtime/build/`，该目录已被 git 忽略；可通过 `DSH_MSYS2_RUNTIME_BUILD_ROOT` 改用其他构建目录。如果仓库位于 Low integrity 的 DSH 沙箱工作区内，编译出的 Cygwin 工具无法在该目录创建共享对象；请把该变量指向沙箱工作区之外的普通目录的 Windows 绝对路径（例如 `C:/msys64/tmp/dsh-runtime-build`）。构建锁定 `msys2-runtime` 3.6.12（commit `50c44b7c03c8a3298dc838b8768973e2020b9ed6`）及对应的 MSYS2-packages recipe revision；更新运行时版本需要 rebase 补丁并同步更新锁定值。构建产物是 `msys2-runtime`/Cygwin 的衍生 DLL；公开分发二进制时需遵守上游许可证及源码提供要求。

## DSH core provider 扩展点补丁

插件架构不要求修改 DSH 源码；但受限运行时要求 DSH Windows ACL 沙箱核心暴露 `privateNamespaceProvider`。为此本仓库同时维护 active DSH core 补丁 [`patches/dsh-core/0001-dsh-provider-seam.patch`](patches/dsh-core/0001-dsh-provider-seam.patch)。该补丁是运行时交付的一部分。请把它应用到用于构建运行时的 DSH 源码检出；范围、基线与移植记录见 [`patches/dsh-core/README.md`](patches/dsh-core/README.md) 与 [`docs/dsh-core-provider-extension-point-port.md`](docs/dsh-core-provider-extension-point-port.md)。官方 stock DSH `0.3.0-rc.2` 不包含该补丁，因此该构建上的受限会话仍会失败，尽管 preset 注册和 `danger-full-access` 可用。

## 快速开始

1. **构建并部署 patched runtime** 到隔离 MSYS2 root（使用上述脚本，或直接用 `scripts/msys2-runtime/0001-dsh-private-object-namespace.patch` 对 `msys2-runtime` 3.6.12 的 commit `50c44b7c03c8a3298dc838b8768973e2020b9ed6` 打补丁构建）。
2. **将 DSH core provider 扩展点补丁应用到用于运行时的 DSH 构建**（见 [`patches/dsh-core/README.md`](patches/dsh-core/README.md)）；官方 stock DSH `0.3.0-rc.2` 缺少这个 active 补丁。
3. **安装本插件包**到 DSH profile，新建会话并选择 `bash-ucrt64` agent preset。该 preset 的 executor 会在受限调用中自动设置 `privateNamespaceProvider`。
4. **在使用 `bash-ucrt64` preset 的受限会话中验证**：运行 `scripts/smoke-test-ucrt64.sh` 与 fork/git 检查：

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
| 宿主机 | Windows 10/11 x64 |
| DSH | 0.3.0-rc.2：preset 注册已验证；active DSH core provider 扩展点补丁维护在 `patches/dsh-core/`，并可应用到 0.3.0-rc.2；在带补丁构建上的受限验收仍待记录；原 provider 验证基于 0.2.3-alpha.4 |
| 沙箱 | `WRITE_RESTRICTED`、Low 完整性、私有对象命名空间 |
| 运行时 | `msys2-runtime-3.6.12-1`，`msys-2.0.dll` `3.6.12-50c44b7c…` |
| git | 沙箱根内 `2.56.1-1` |

完整分析见 `docs/dsh-bash-ucrt64-discussion.zh.md`：七步迭代记录（含实际命令、日志原文与验证输出），以及把每条引用对应到 `docs/history/logs/` 文件的证据索引。

## 已知限制

- 第一版仅注册跟随 shipped `standard` 组合的 `bash-ucrt64` preset；`minimal` / `ptc` 与 persistent terminal 工具属于后续工作。
- 宿主与 shipped Web agent presets 仍暴露 Windows 原生（PowerShell）shell 工具；使用 MSYS2 bash 请选择 `bash-ucrt64` preset。一个会话同一时间只应使用一种 shell preset。
- 官方 DSH `0.3.0-rc.2` 的沙箱核心不包含该 provider 扩展点，因此该未打补丁构建上的受限 `bash-ucrt64` 会话会失败。本项目在 [`patches/dsh-core/0001-dsh-provider-seam.patch`](patches/dsh-core/README.md) 维护该 DSH core 补丁；请将其应用到 DSH 构建。这是运行时必需的补丁。
- MSYS2 路径语义（`/d/...`、`/tmp` = `<msys2Root>\tmp`）仅适用于 MSYS2 工具；DSH 自带的 `read` / `grep` / `glob` / `edit` 只接受 Windows 原生路径或工作区相对路径。
- 运行时构建脚本已在干净的 MSYS2 UCRT64 工具链上完成端到端验证：xmake 任务成功构建 `msys2-runtime` 3.6.12，部署 dry-run 通过。运行时补丁仍锁定该版本；更新版本需要 rebase。
- Git for Windows 自带同类 runtime，在受限令牌下故障相同；需要把同一补丁 rebase 到它的 `msys-2.0.dll` 源码。补丁模式与 runtime 无关。
- `docs/history/logs/` 中的日志是原始诊断输出：包含进程 ID 与本次运行专用标记，不包含本地文件系统路径。
