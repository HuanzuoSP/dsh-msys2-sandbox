# DSH bash-ucrt64 架构目标：从宿主 `ctx.shell` 重定向到真正的 agent preset

> 状态：插件侧实现（2026-12-17 校正）：仓库根目录插件包已具备独立 executor、`bash-ucrt64` preset 注册，以及 **Settings → MSYS2 UCRT64 Bash** 设置页（编辑 `bashPath` / `msys2Root`）；preset 注册、volatile 配置重注册和设置页客户端注册均有单元测试覆盖。preset 在官方 DSH 0.3.0-rc.2 上可以注册并被会话选中。DSH core provider 扩展点补丁位于 `patches/dsh-core/0001-dsh-provider-seam.patch`，作为受限运行时的 active patch 随仓库维护，并已确认可干净应用到 `0.3.0-rc.2` 对应文件。官方 stock `0.3.0-rc.2` 不包含该补丁，受限执行仍会失败；插件架构本身不要求修改 DSH 源码，带该补丁的 DSH 构建上的受限端到端验收仍需完成/记录。
>
> 参考项目：[dsh-bash-native](https://github.com/SpookyWaste/dsh-bash-native)（`bash-native` / `bash-native-minimal` / `bash-native-ptc` 三个 agent preset 的实现）
>
> 关联：[bash-ucrt64 README](../README.md) · [MSYS2 沙箱兼容说明](../README.zh.md) · [DSH 沙箱私有命名空间讨论](dsh-bash-ucrt64-discussion.zh.md)

**架构目标**：参照 `dsh-bash-native`，让 MSYS2 UCRT64 bash 成为 DSH agent preset 体系里可选、可切换的 shell，而不是通过改写宿主层 `ctx.shell` 和宿主工具行来暗中替换默认 shell；同时保留现有的 ACL 沙箱和 MSYS2 私有对象命名空间能力。

**边界**：插件架构本身不依赖修改 DSH 源码，插件实现落在本仓库根目录的插件包、bundle/profile 配置、测试与文档中。为了让受限运行时正常工作，DSH Windows ACL 沙箱核心需要应用本仓库维护的 DSH core provider 扩展点补丁（`patches/dsh-core/`）以及 MSYS2 runtime patch（`patches/msys2-runtime/`）；两个补丁都是运行时交付的一部分，不属于插件架构。

## 改造前状态与问题

- 改造前，`dsh-bash-ucrt64` 是宿主层（host plane）bundle：`bash-ucrt64` 行在 `apply()` 里直接重定向宿主层 `ctx.shell`（由 shipped `pwsh-sandbox` 行提供的 executor），并覆盖根层 `tool-bash` / `tool-pwsh` 行。
- 它没有注册 agent preset，也没有自己的 preset 声明；因此它和 `dsh-bash-native` 的 preset 体系不对称，不能按会话从 preset roster（预设列表）切换，只能影响回退到宿主层 `ctx.shell` 的场景。
- 已记录的错配：Windows 上 shipped Web agent presets（`standard`、`ptc`、`cordis` 的 `tool-pwsh`，`minimal` 的 `persistent-pwsh`）注入的宿主层 `ctx.shell` 已被换成 MSYS2 bash，于是出现“工具名/说明是 PowerShell，实际执行是 bash”的情况，不是干净的 MSYS2 bash 入口。
- 当 profile 的 `selectedDefault` 指向 native bash preset（如 `bash-native`）时，普通会话默认走 native preset，会掩盖上述问题，但没有消除架构上的不对称。

## 参考项目：dsh-bash-native

本目标的 preset 形态直接参考 `dsh-bash-native`（独立的 DSH profile bundle）：

- `src/presets.ts`：Host 插件注入 `agentPresets`，调用 `ctx.agentPresets.register(definition)` 注册 preset；注册失败会显式暴露，dispose 时反注册。
- `src/preset-source.ts`：从宿主安装读取 shipped preset（`standard` / `minimal` / `ptc`），避免复制一份容易过期的 preset 正文。
- `src/preset-data.ts`：按 id 替换 shipped preset 的 shell 面为隔离 realm group（`isolate: { shell: true, terminals: true }`），在组内挂载 executor 与 `tool-bash` 等工具行；shipped preset 形状变化时抛出错误而不是静默降级。
- `src/index.ts` + `src/argv.ts`：executor 在自己的 preset 域内提供 `ctx.shell` 并构建 argv/env；preset 不替换宿主 `ctx.shell`。
- 迁移到 `dsh-bash-ucrt64` 时复用这一结构：注册 `bash-ucrt64` preset，在 realm 内挂载 MSYS2 bash executor（带 `privateNamespaceProvider`）与 `tool-bash`，并保留现有沙箱与运行时校验。

## 插件架构与 DSH core 补丁

**插件架构本身不依赖修改 DSH 源码**：preset、executor、设置页和客户端宿主行全部位于本仓库插件包、bundle/profile 配置、测试与文档中；DSH 既有的 agent preset API、`dsh.client`、`settings.section`、`ctx.configForms` 与 `volatile` Config 机制足以承载这些实现，不需要改写 DSH 核心来改变插件架构。

但完整运行时需要 DSH 核心提供私有命名空间 provider 扩展点；这不是插件架构的补丁，而是运行时的 DSH core 补丁。该补丁是当前交付的一部分，随仓库持续维护：

- 补丁文件：`patches/dsh-core/0001-dsh-provider-seam.patch`；应用说明见 [`patches/dsh-core/README.md`](../patches/dsh-core/README.md)。
- 移植基线：0.3.0-rc.1（commit `67501339d4`），并已确认可干净应用到 0.3.0-rc.2 的对应文件；移植记录见 [`docs/dsh-core-provider-extension-point-port.md`](dsh-core-provider-extension-point-port.md)，设计见 [`docs/dsh-sandbox-private-namespace-provider-rfc.md`](dsh-sandbox-private-namespace-provider-rfc.md)。
- 补丁范围：`sandbox-windows-acl` 的私有命名空间实现、`sandbox-local` / `sandbox` 的 provider 扩展点、`win32-process` 的额外继承 handle；不包含插件包、`msys2-namespace.mjs` 或 MSYS2 runtime 补丁。
- Windows ACL 沙箱的 `privateNamespaceProvider` 扩展点不在官方 stock DSH `0.3.0-rc.2` 中；未应用该补丁的构建上，preset 可注册、`danger-full-access` 可用，但 `read-only` / `workspace-write` 执行失败。要让运行时正常运行，应对用于运行插件的 DSH 构建应用该补丁；未应用补丁的 stock 构建不是受限运行时的受支持配置。
- DSH 现有的 agent preset API（Host 插件注入 `agentPresets`、`ctx.agentPresets.register()`、preset 内的 `cordis:group` 与 `isolate: { shell: true, terminals: true }`）已经足够承载新的 `bash-ucrt64` preset，不需要为插件架构改核心。
- 移除宿主 `bash-ucrt64` 重定向和根层 `tool-bash` / `tool-pwsh` 覆盖属于 profile / bundle patch 的改动，不属于 DSH 核心源码。
- 设置页与客户端发现使用 DSH 既有的 `dsh.client`、`settings.section`、`ctx.configForms` 与 `volatile` Config 机制；不修改 DSH 的 Settings 或 client-modules 实现。裸包名空宿主行是插件自身 `cordis.patch.yml` 的组合声明，不是 DSH 源码修改。
- executor 形态已明确：preset 内使用**独立的 MSYS2 bash executor 插件**（提供 preset realm 的 `ctx.shell`，具备 `LocalBashExecutor` 等价能力）；**不采用**挂载 shipped `@deepseek-ai/dsh-pwsh-sandbox` 行后复用现有 `argv()`/`resolve()` 重定向逻辑的方案。工程上需要解决 workspace bundle 解析 `@deepseek-ai/*` 的依赖/打包方式（可参考 `dsh-bash-native` 的包依赖方式）。
- 当前待完成的验收是在应用了该 DSH core 补丁的 DSH 构建上验证 preset roster、MSYS2 bash 下的 fork / exec / 管道、`git` / `curl` 等 MSYS-linked 工具、受限模式下的 marker / handle / SID、写边界以及 native preset 不受影响。官方未打补丁的 `0.3.0-rc.2` 上已确认受限执行失败（`couldn't create signal pipe, Win32 error 5`）。

## 目标形态

1. **注册真正的 MSYS2 UCRT64 bash preset**
   - 在 preset roster 中提供独立选项：id `bash-ucrt64`，显示名 “MSYS2 UCRT64 Bash (Windows)”，与 `bash-native` 系列并列。
   - 会话选择该 preset 时，bash 工具应解析到 preset 自己隔离的 `shell` 服务，而不是宿主 `ctx.shell`。
2. **preset 内自洽的 shell 面**
   - 在 preset 的隔离 realm 内挂载独立的 MSYS2 bash executor 插件和 `@deepseek-ai/dsh-tool-bash`；第一版仅覆盖 `standard` 形态的一次性 `bash` 工具，`minimal` / `ptc` 与 persistent shell 不在本目标内。
   - 暴露的工具名称、说明与实际执行引擎一致（`bash` 工具配 MSYS2 bash），不再出现 PowerShell 标签落到 bash executor 的情况。
   - executor 明确不在 shipped `@deepseek-ai/dsh-pwsh-sandbox` 行上做挂载后重定向；实现时解决 workspace bundle 解析 `@deepseek-ai/*` 的依赖/打包约束，参考 `dsh-bash-native` 的包依赖方式与 preset 组合方式。
3. **bundle 行与客户端发现**
   - `cordis.patch.yml` 保留 `bash-ucrt64-presets`（`presets.js`）注册 preset，并增加空的裸包名宿主行 `bash-ucrt64-client-host`（`host.js`）。`dsh-client-modules` 只从裸包名 Loader 行发现 `dsh.client`，因此该行只负责让浏览器端 `client.js` 被扫描和加载，不在宿主层挂载 executor。
   - 包根导出 `.` 指向 `host.js`，executor 保留在 `index.js`（同时提供 `./executor` 导出）；preset 内通过文件 URL 挂载 executor，不改变宿主 `ctx.shell`。
   - 客户端以 `dsh.client` 声明 `platform: web` 与 `./client` 导出；`client.js` 属于插件包，必须列入 `files` 并通过打包校验。
4. **设置 UI 与配置生命周期**
   - `bash-ucrt64-presets` 行的 `bashPath` / `msys2Root` 声明为 `volatile` 配置，由 DSH settings service 暴露；其余字段保持普通配置，继续通过 YAML 设置。
   - `client.js` 通过 `settings.section`（id `bash-ucrt64`）注册浏览器端表单，用 `ctx.configForms` 读取有效值与 override；保存写入 override，重置删除 override；表单校验绝对 Windows 路径并提示写入结果。
   - 配置变更通过 `loader/volatile-update` 触发 preset 重新注册：新建会话使用新路径，已有会话保持创建时的 revision；设置页只在当前 profile 提供对应 settings namespace 时出现。
   - 设置页不负责选择 `selectedDefault`，也不替代 YAML 的 profile/bundle 配置；其目标是为最常改的两个路径提供安全的在线覆盖入口。
5. **DSH core provider 扩展点补丁作为运行时前提**
   - `patches/dsh-core/0001-dsh-provider-seam.patch` 是 active runtime patch；应用到 DSH 构建后，`read-only` / `workspace-write` 才能通过 `privateNamespaceProvider` 创建私有对象命名空间。
   - 插件架构保持不变：插件本身不要求 DSH 源码改动，但运行时的 DSH 构建必须包含该 provider 扩展点，并与 `patches/msys2-runtime/` 的 runtime patch 配套。
   - 补丁的基线、移植说明与沙箱测试随补丁维护；DSH 升级时需要 rebase 并重跑对应测试。
6. **保留现有沙箱与运行时约束**
   - 受限模式（`read-only` / `workspace-write`）继续设置 `privateNamespaceProvider`，由 ACL runner 每次执行创建私有对象命名空间、加入 capability SID（能力 SID）、注入 `DSH_MSYS2_PRIVATE_NAMESPACE` / `DSH_MSYS_NAMESPACE_HANDLE` / `DSH_MSYS_NAMESPACE_SID`；并清除调用方伪造的同名变量。
   - 继续 fail-closed 校验 patched `msys-2.0.dll` 的 marker；`danger-full-access` 保持不创建私有命名空间。
   - 需要新增/更新环境提示，明确 MSYS2 路径语义（如 `/d/...`、`/tmp` 对应 `<root>\tmp`）以及 DSH 宿主工具只认原生路径的边界。
7. **宿主层收敛**
   - preset 实现并验证后，移除宿主层 `ctx.shell` 的 monkey-patch 和根层 `tool-bash` / `tool-pwsh` 覆盖，宿主层恢复 shipped 默认行为；不保留兼容 fallback。
   - 同一会话不得同时暴露两套 shell 工具，也不得让宿主工具行和 preset 工具行指向不同引擎。
8. **默认选择与切换方式**
   - `agent-preset-registry` 的 `selectedDefault` 保持可配置；新会话按所选 preset 生效，已有会话保持其创建时的 revision。
   - native bash preset 的行为和宿主环境清洗不受影响；两种 shell 的路径、`/tmp`、环境变量语义在文档中分别说明。

## 实施步骤（即目标架构）

1. **独立 MSYS2 bash executor 插件**（本仓库插件包根目录）
   - 提供 preset realm 自己的 `ctx.shell`（`LocalBashExecutor` 子类或等价实现），argv 为 `[msys2Root\usr\bin\bash.exe, -c, command]`。
   - `resolve()` 构建 UCRT64 环境（`MSYSTEM=UCRT64`、ucrt64/usr bin 在 `PATH` 前面、`GOROOT` 等）；受限模式设置 `privateNamespaceProvider` 指向 `msys2-namespace.mjs`，清除调用方伪造的 `DSH_MSYS*` 变量，并 fail-closed 校验 patched `msys-2.0.dll`；`danger-full-access` 保持不创建私有命名空间。
   - 按 `dsh-bash-native` 的包依赖方式解决 `@deepseek-ai/*` 的解析/打包，不挂载 shipped `pwsh-sandbox` 行、不重定向宿主 executor。
2. **preset 注册入口**
   - 增加类似 `dsh-bash-native/presets` 的 Host 插件入口：注入 `agentPresets`，从宿主安装读取 shipped `standard` preset，把其中 `tool-bash` / `tool-pwsh` 的 shell 面替换为隔离 realm group（`isolate: { shell: true, terminals: true }`），组内挂载上述 executor、`@deepseek-ai/dsh-tool-bash` 以及 `standard` 所需的 terminal 行（persistent 行保持 disabled）。
   - 将 `bashPath` / `msys2Root` 声明为注册行的 volatile Config；监听 `loader/volatile-update`，在当前配置变化时反注册旧定义并用新执行器配置重新注册，保留已有会话的 revision；注册 settings 的 `{ auto: false }` 展示策略。
   - 调用 `ctx.agentPresets.register()` 注册 id 为 `bash-ucrt64` 的 preset；处理重复注册与 dispose 反注册；shipped preset 形状变化时抛出错误而不是静默降级。
3. **DSH core provider 扩展点补丁**
   - 保持 `patches/dsh-core/0001-dsh-provider-seam.patch` 为 active patch；按 [`patches/dsh-core/README.md`](../patches/dsh-core/README.md) 应用到用于运行插件的 DSH 构建，并按 [`docs/dsh-core-provider-extension-point-port.md`](dsh-core-provider-extension-point-port.md) 记录移植/测试。
   - 保持它与插件侧 `msys2-namespace.mjs` 的 provider 契约一致；DSH 版本变化时 rebase patch 并更新基线与记录。
4. **客户端设置页与客户端宿主行**
   - 新增 `client.js`，在 `dsh.client` 中声明 `platform: web`、`inject` 与 `./client` 导出；通过 `settings.section` 注册设置页，使用 `ctx.configForms` 订阅和提交 `bashPath` / `msys2Root` 的 override/重置，并做绝对路径与失败状态提示。
   - 新增 `host.js` 空宿主行并在 `cordis.patch.yml` 插入裸包名 `bash-ucrt64-client-host`：`dsh-client-modules` 只扫描裸包名行，该行只提供客户端发现入口，不挂载 executor。
   - 调整 `package.json` 的根导出为 `host.js`，保留 `./executor` 指向 `index.js`，并把 `host.js`、`client.js` 纳入 `files` 与打包校验。
5. **bundle / profile 收口**
   - 把 `cordis.patch.yml` 中的宿主 `bash-ucrt64` 重定向和根层 `tool-bash` / `tool-pwsh` 覆盖替换为 preset 注册行与客户端宿主行；确保后者不注册 shell executor、工具或 preset。
   - 视需要调整 `agent-preset-registry` 的 `selectedDefault`；确保同一会话只有一套 shell 工具、宿主层默认 shell 恢复 shipped 行为。
6. **验证**
   - 按下面验收标准在当前 DSH 版本上完成端到端验证，并同步测试与 README。

## 验收标准

- preset roster 出现 MSYS2 UCRT64 bash 选项；新建并选择该 preset 的会话中，`bash` 工具显示名/说明与实际执行引擎一致。
- `bash` 工具能通过 MSYS2 UCRT64 bash 正常执行命令、管道、命令替换和 fork 子 shell；在 `workspace-write`/`read-only` 下写入边界仍由 ACL 沙箱约束。
- 受限会话的子进程中存在合法的 marker / handle / SID，伪造值被剥离；`danger-full-access` 下不创建私有命名空间。
- `standard` / `ptc` / `cordis` / `minimal` 等 shipped preset 不再出现“pwsh 工具落到 MSYS2 bash executor”的错配。
- native bash preset（`bash-native`、`bash-native-minimal`、`bash-native-ptc`）行为不变；从 native 与 MSYS2 preset 切换时环境互不泄漏（`MSYSTEM`、`PATH`、`/tmp` 语义各自正确）。
- 仓库根插件包的测试与 README 已同步更新；`dsh-bash-ucrt64` 已知问题条目在实现后移除或标为已解决。
- **设置页验收**：当前 profile 提供 `bash-ucrt64-presets` settings namespace 时，Settings 中出现 **MSYS2 UCRT64 Bash**（id `bash-ucrt64`）；表单显示有效值，保存后写入 override 并让新建会话使用新路径，已有会话保持原 revision；重置可恢复下层配置；非法路径或 Host 拒绝时给出可见反馈。
- **客户端发现验收**：bundle 包含空的裸包名 `bash-ucrt64-client-host` 行，包根导出为 `host.js`，executor 仍由 `index.js`/`./executor` 提供；`client.js` 与 `host.js` 均出现在打包文件清单中，设置页注册有单元测试覆盖。
- **DSH core 补丁验收**：`patches/dsh-core/0001-dsh-provider-seam.patch` 作为 active patch 随包分发，可应用到目标 DSH 构建的 provider 扩展点基线；应用该补丁的 DSH 上受限模式能够创建私有命名空间并完成 marker / handle / SID 与写边界验收。

## 非目标 / 后续

- 插件架构不要求修改 DSH 源码；插件实现只使用 DSH 现有 API 与扩展点，在插件、bundle/profile 配置层实现。
- 受限运行时的 DSH core provider 扩展点补丁由 `patches/dsh-core/` 作为 active 运行时交付维护；它不是插件包的一部分，但应用它是 confined 运行时的前提。
- 不采用“挂载 shipped `@deepseek-ai/dsh-pwsh-sandbox` 行 + 重定向其 `argv()`/`resolve()`”的方案。
- 不保留宿主层重定向或兼容 fallback。
- 第一版目标为 `standard` 形态的一次性 `bash` 工具；`minimal` / `ptc` 变体及 persistent shell / 终端面板作为后续扩展。
- 设置页当前只覆盖 `bashPath` / `msys2Root`；不提供文件选择器或自动探测，其余配置继续通过 YAML 设置。
- `bash-ucrt64-client-host` 是客户端发现 shim，不是第二个 shell executor；不在该行挂载 shell、工具或额外 preset。
- 后续可评估把 `msys2-namespace.mjs` provider 抽成独立包供多个 shell 插件复用。
