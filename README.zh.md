# DSH × MSYS2 UCRT64 沙箱兼容（私有对象命名空间）

在不关闭 DSH Windows ACL 沙箱的前提下，运行 MSYS2 UCRT64 与 Git Bash 工具链。

沙箱为每条命令创建 `WRITE_RESTRICTED` 令牌（deny-only restricting SID 列表、Low 完整性）和每次执行独立的私有对象命名空间。Cygwin 系运行时会创建 Windows Object Manager 对象——`cygpid` section、sigwait 管道、匿名管道、`winpid` 符号链接、AF_UNIX socketpair——这些对象的 DACL 必须授予本次执行的 SID，否则令牌的第二次访问检查会拒绝。第二类更隐蔽的故障来自 Cygwin 的环境模型：MSYS `exec` 留下精简的 Win32 环境块，下一次 `fork` 继承它且没有 spawn 信息可回退，于是丢失命名空间身份、fork 返回 `EAGAIN`。

本仓库包含修复的两半、把它们接起来的插件、完整分析文档，以及背后的原始诊断日志。

状态：已在 DSH 0.2.3-alpha.4 上端到端验证（fork 探针、`git ls-remote`、本地 `git clone`）；DSH 核心改动已移植到 0.3.0-rc.1，通过类型检查与 provider 单测，但该移植尚未做端到端验证。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `runtime/` | `msys2-runtime` 补丁：正式版 `0001-…patch` 与诊断版 `0001-…-dev.patch`、`check-fork-pid.pl` 回归探针、以及运行时侧文档 |
| `dsh-core/` | DSH 侧 provider 扩展点补丁、RFC、0.3.0-rc.1 移植记录 |
| `dsh-plugin/` | `dsh-bash-ucrt64` 插件，含无依赖的 `msys2-namespace.mjs` provider |
| `docs/` | 完整分析（问题 → 架构 → 迭代记录），中英双版 |
| `logs/` | 诊断构建产出的原始 `dsh-diag` 日志，说明见 `logs/README.md` |

## 修复的两半

**沙箱侧（`dsh-core/`）**：`PrivateNamespaceProvider` 扩展点。核心保留通用机制（SID 转换、logon SID 边界、`CreatePrivateNamespaceW`、可继承句柄复制、`{handle}` 展开、单一 `destroy()` 所有者），由无依赖 provider 提供 capability SID、命名空间 SDDL 与子进程环境。runner 通过 `--private-namespace-provider` 加载；未知契约版本失败关闭。

**运行时侧（`runtime/`）**：`msys2-runtime` 补丁，把该 SID 写入运行时创建对象的 DACL，并在每次 `fork` 的 `CreateProcessW` 之前重新导出命名空间环境。

两半缺一不可：令牌与命名空间在沙箱 runner 进程内创建，子进程环境也无法在启动后修补。

## 快速开始

1. **构建运行时**（在 MSYS2 构建环境中，针对 msys2-runtime 3.6.12，commit `50c44b7c03c8a3298dc838b8768973e2020b9ed6`）：

   ```bash
   patch -p1 < runtime/0001-dsh-private-object-namespace.patch
   ```

   需要 `dsh_diag` 日志（`$TMP/dsh-diag.log`）时改用 `runtime/0001-dsh-private-object-namespace-dev.patch`。

2. **应用 DSH 核心扩展点**：

   ```bash
   git -C /path/to/deepseek-harness apply /path/to/dsh-core/0001-dsh-provider-seam.patch
   ```

3. **安装插件**并把策略指向 provider：

   ```yaml
   privateNamespaceProvider: "<profile>/plugins/dsh-bash-ucrt64/msys2-namespace.mjs"
   ```

   插件改动的 Cordis 行见 `dsh-plugin/README.md`。

4. **在受限 UCRT64 会话中验证**：

   ```bash
   perl runtime/check-fork-pid.pl          # 期望 rc=0 且子进程 PID 为正
   git init -q r1 && git -C r1 -c user.name=t -c user.email=t@t.invalid commit -q --allow-empty -m init
   git ls-remote r1                        # 期望 rc=0
   git clone r1 c1                         # 期望成功
   ```

## 已验证环境

| 项 | 值 |
| --- | --- |
| 宿主机 | Windows 10 Pro for Workstations，build 26100.4652，x64 |
| DSH | 0.2.3-alpha.4（Electron 44.11.5） |
| 沙箱 | `WRITE_RESTRICTED`、Low 完整性、私有对象命名空间 |
| 运行时 | `msys2-runtime-3.6.12-1`，`msys-2.0.dll` `3.6.12-50c44b7c…` |
| git | 沙箱根内 `2.56.1-1` |

完整分析见 `docs/dsh-msys2-sandbox-discussion.zh.md`：七步迭代记录（含实际命令、日志原文与验证输出），以及把每条引用对应到 `logs/` 文件的证据索引。

## 已知限制

- 0.3.0-rc.1 的核心移植通过类型检查与 provider 单测，但尚未端到端验证；
- AF_UNIX socket 管道那处改动未验证，也**不是**取得验证结果所必需的，仅作加固保留；
- Git for Windows 自带同类运行时，在受限令牌下故障相同；需要把同一套补丁 rebase 到它的 `msys-2.0.dll` 源码。沙箱扩展点与运行时无关；
- `logs/` 中的日志是原始数据，包含本地路径与进程 ID。

## 许可证

MIT，见 `LICENSE`。版权行是占位符，发布前请替换为你自己的名字或组织。
