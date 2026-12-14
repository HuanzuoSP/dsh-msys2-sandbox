# DSH harness 0.3.0-rc.1：provider seam 移植记录

## 目的与结论

把 0.2.3-alpha.4 上已验证的 sandbox provider seam 移植到 `0.3.0-rc.1`，作为**升级候选**。当前运行版本仍是 0.2.3 树（`vendor/deepseek-harness` @ `224881dd`），本次不切换主干（方案 B：双轨）。

## 来源与目标

| 项 | 值 |
| --- | --- |
| 源提交 | `da0d9842`（0.2.3 上游）→ `224881dd`（本仓库两条提交） |
| 改动规模 | 16 文件，+641/−16 |
| 目标树 | `D:\codex\dsh-codex-agent\vendor\deepseek-harness-rc1-seam`（worktree） |
| 目标基线 | `0.3.0-rc.1` 的 `bb6cdc38` |
| 分支 | `dsh-provider-seam` |
| 提交 | `67501339 refactor(sandbox): port the private-namespace provider seam to 0.3.0-rc.1` |

用 `git apply` 直接改写源码（不是 `git am` 的补丁提交）。文本层面 `git apply --check` 对 `bb6cdc38` 通过，无冲突。

## 验证结果

| 检查 | 结果 |
| --- | --- |
| `pnpm install`（rc.1 依赖） | 通过，1m18s |
| `tsc -b`（`sandbox` / `sandbox-local` / `sandbox-windows-acl`） | 通过 |
| `vitest run packages/sandbox/sandbox-windows-acl/tests/private-namespace.spec.ts` | 4/4 通过 |
| `sandbox-local/tests/local.spec.ts` | 未运行：rc.1 的 vitest 配置将 `packages/sandbox/sandbox-local/tests/**` 排除在默认项目外 |
| 端到端（真实应用 + 沙箱 + git） | **未做** |

## 未覆盖项

1. `bash-ucrt64` 插件不在 harness 内（`msys2-namespace.mjs`、`cordis.patch.yml`），需要单独对齐 rc.1 的 preset/shell 接口；
2. 运行时补丁（`integrations/dsh/msys2-private-namespace/0001-*`）与 harness 版本无关，继续沿用；
3. 桌面应用的 rc.1 构建与 smoke 验收未做。

## 后续切换步骤（候选方案 A）

1. 在 worktree 里跑受影响的单测与 `pnpm run build:artifacts`；
2. 用 rc.1 构建桌面应用并启动，在 `dsh-bash-ucrt64` 会话跑：
   - `check-fork-pid.pl`
   - `git ls-remote` / 本地 `clone`
   - `smoke-test-ucrt64.sh`
3. 通过后：把 `vendor/deepseek-harness` 切到 rc.1，更新 `vendor/README.md` 的上游 SHA 与本地修改清单、外层仓库 gitlink；
4. 旧 0.2.3 树归档保留一个版本，便于回滚。

## 回滚/清理

```bash
# 放弃 rc.1 移植（保留 rc.1 原树）
git -C D:/codex/dsh-codex-agent/vendor/deepseek-harness-0.3.0-rc.1 worktree remove ../deepseek-harness-rc1-seam --force
git -C D:/codex/dsh-codex-agent/vendor/deepseek-harness-0.3.0-rc.1 branch -D dsh-provider-seam
```

注意：`git worktree list` 中 `deepseek-harness-0.3.0-rc.1` 自身显示为 detached/prunable，这是该目录原本的 worktree 注册状态；`vendor/deepseek-harness`（当前运行树）与 `deepseek-harness-rc1-seam`（移植分支）互不影响。
