# Workspace Sentinel for DeepSeek Harness

一个只面向 **DeepSeek Harness（DSH）** 的 Host 插件：记录任务中由 Agent 创建的文件，阻止把临时文件堆到项目根目录，并在满足明确的安全门禁后精简工作区。

核心原则：只处理能确认属于本次任务、由 Agent 创建的文件。任务开始前已有的文件、无法确认归属的文件、符号链接和受保护路径默认不动。

当前版本 `0.3.0` 不限制 DSH 版本（已移除 `engines.dsh` 与 DSH `peerDependencies`），可在任意 DSH 版本上加载；实际适配与验证环境为 DSH `0.4.1-alpha.1`，没有第三方运行时依赖。

## 两种工作流

### 内容产物（PPT、文档、表格、PDF、图片、HTML）

1. 任务开始后建立 `artifact` 任务。
2. Agent 把草稿、渲染中间页和提取文件写到任务专属 scratch，而不是项目根目录。
3. 登记最终候选和需要删除的中间文件。
4. 只有一个候选时 Agent 可直接选定；有多个版本时 **必须由用户选择保留哪一版**，用户选版前不会删除候选。
5. 最终成品和必要的 support 文件保留；已登记的、确认由本次任务创建的中间文件会被 **永久删除，不进回收站，不可恢复**。
6. 归属不明、计划后被修改、位于受保护路径或属于 preexisting 的文件会出现在 `skipped`，不会为了“清干净”而冒险删除。

### 软件项目

1. 生成运行清单：`keep` 运行时文件、可恢复 `quarantine` 的源码/测试/文档、验证命令和云端保存目标。
2. 向用户展示清单与摘要 digest。**Agent 生成后交用户确认，确认后才可执行最终精简。**
3. 用户明确批准后，源码等文件移动到项目外的 **quarantine 隔离区**，不是永久删除。验证失败会按日志恢复。
4. 只有目标产物通过一次性退出验证，或长驻应用通过 readiness 检查，精简才算成功。
5. 回收区不会自动清空。永久 `purge` 必须由用户另行明确要求；未完成恢复的批次禁止 `purge`。

## 云端验证与本地精简

GitHub 不是唯一条件。只要用户明确表示要把项目保存到某个云端，云端保存完成后才可精简本地。

- 普通目标可使用用户明确确认的 `user-confirmed` 证据。
- 计划内含 `.git` / `.svn` / `.hg`（包括隔离目录内嵌套的仓库）时，必须使用可执行的 `readback` 验证，不能只凭口头确认。
- 上传命令成功、Agent 自称“已经上传”都不算云端验证；验证失败时门禁保持关闭。

## 安装

不限制 DSH 版本；已在 DSH `0.4.1-alpha.1` 验证。插件使用 DSH `0.4.1` 的工具与事件契约，更早版本不保证这些钩子会被触发。

通过 DSH 插件管理器安装本地目录：

```bash
dsh plugin --profile <profile> add /path/to/workspace-sentinel
dsh --profile <profile> --dump-config
```

也可以在 DSH 的 **Plugins** 页面选择 **Add plugin** 并指定本目录。安装后重启或重新加载 profile。插件的 `cordis.patch.yml` 会插入 `workspace-sentinel` 行（模块名 `dsh-workspace-sentinel`）。

安装后，共享 Skill 会通过 `ctx.skills.register()` 以 `workspace-sentinel` 名称出现在模型可见的 Skill 目录中，无需复制到项目目录。

## DSH 集成方式

插件只使用 DSH 的通用扩展点，不占用 `fs/*-intent` 单槽：

| 扩展点 | 行为 |
|---|---|
| `tools/pre-execute`（waterfall，等待完成） | 对 `pwsh` / `bash` 在命令执行前保存工作区快照；对 `write` / `edit` / `apply_patch` 拒绝直接写入 `tmp/`、`temp/`、`scratch/`、`debug/` 或 `*.tmp` / `*.temp` / `*.log` 等临时路径；对软件项目的 `finalize` 命令，未批准时拒绝，已批准时通过 DSH 审批通道请求用户确认。 |
| `tools/post-execute`（waterfall，等待完成） | 在工具结果结算前记录证据：`write` / `edit` / `apply_patch` 的写入目标（含 `*** Move to:` 目标，改名或复制自 preexisting 文件的路径仍标记为 preexisting）；`pwsh` / `bash` 通过前后快照差异记录新建/修改文件。只处理 `isError === false` 的成功结果。 |
| `session/event` | 仅在显式开启 `autoFinalizeOnTurnEnd: true` 时，回合正常结束后自动精简已选定单版本的 artifact 任务；默认关闭，必须显式运行 `finalize`。 |
| `session/disposed` | 会话销毁时清理该任务的插件 scratch 目录。 |
| `ctx.skills.register()` | 注册内置的 `workspace-sentinel` Skill。 |

适配细节：

- 通过 `ctx.get('sessions')` 与 `ctx.get('workingDirectory')` 解析真实 Session 与当前工作目录（不依赖旧版 `agent.session` 字段）；工具调用使用 DSH `0.4.1` 的真实工具名与参数：`write` / `edit`（`file_path`）、`apply_patch`（`input`）、`pwsh` / `bash`（`command`）。
- 工作目录经 `realpath` 归一化，符号链接/junction 路径也能关联任务。
- 证据写入在任务级锁内重新加载状态并持久化，避免并行工具调用丢失记录。
- 绑定到非本地执行主机（`exec.host` 存在）的工具调用不处理，相关文件保持 unknown，不会被删除或隔离。

## 使用方式

Agent 通过内置 Skill 和 JSON CLI 操作。`ROOT` 是插件根目录（内置 Skill 的 `skill_resources` 基目录），`DATA` 是插件实际解析的数据目录（默认 `$DSH_HOME/workspace-sentinel` 或 `~/.dsh/workspace-sentinel`；配置了 `dataDir` 时以配置为准，并会写入注册给模型的 Skill）。所有命令 stdout 只输出一个 JSON 对象：

```bash
node "<ROOT>/src/cli.js" start \
  --data-dir "<DATA>" --root "<task root>" --mode artifact
```

DSH 明确提供 session ID 时可追加 `--session "<session id>"`。省略时，插件只在同一根目录中恰好有一个活动任务时自动关联；多个活动任务共享根目录时保持未关联，文件按 unknown 处理而不误删。

常用命令：`start`、`set-mode`、`status`、`artifact-plan`、`select-final`、`software-plan`、`approve-plan`、`cloud-verified`、`cloud-readback`、`finalize`、`restore`、`purge`。

任务开始后，临时输出应写入返回的 `scratchDir`。不要用 `rm -rf` 或手写脚本绕过清理协议。

## 恢复与清空

```bash
node "<ROOT>/src/cli.js" restore --data-dir "<DATA>" --batch "<batch id>"
node "<ROOT>/src/cli.js" purge --data-dir "<DATA>" --batch "<batch id>"
```

`restore` 只恢复隔离批次并避免覆盖后来重新出现的源文件。恢复被冲突阻挡的条目会保持可重试：处理掉冲突路径后再次执行 `restore` 即可。`purge` 是单独的永久操作，不能随任务结束自动触发。仍处于 `partially-restored` 或 `rollback-incomplete` 的批次不能直接 `purge`，必须先完成恢复。内容产物的永久删除与软件 quarantine 是两套不同路径，不要混用。

## 配置

可选配置写在 profile patch 中 `workspace-sentinel` 行：

```yaml
- id: workspace-sentinel
  config:
    autoFinalizeOnTurnEnd: false
    # dataDir: D:/path/to/workspace-sentinel-data
```

- `autoFinalizeOnTurnEnd`：默认 `false`；设为 `true` 时，artifact 任务在回合正常结束且已选定最终版本时会自动执行 `finalize`。
- `dataDir`：覆盖插件数据目录。默认使用 `$DSH_HOME/workspace-sentinel`，未设置 `DSH_HOME` 时使用 `~/.dsh/workspace-sentinel`。

## 数据位置

- 默认：`$DSH_HOME/workspace-sentinel`，无 `DSH_HOME` 时 `~/.dsh/workspace-sentinel`。
- 任务状态、审计 JSONL、scratch 和软件 quarantine 都放在项目外；项目根只保留目标或显式隔离结果。

## 安全边界

- 永久删除只允许 plugin-owned scratch，或本次任务开始后观察到的 Agent 创建文件。
- `write` / `edit` / `apply_patch` 与 Shell 快照会把改名或复制后与原有文件指纹相同的新路径标记为 preexisting，避免把用户原文件当作临时产物删除。
- 任务前已有的文件和未观察到的新文件永不永久删除。
- 文件在计划后发生变化会被跳过；隔离目录在计划后新增文件（包括 `.env`、嵌套 `.git`）也会触发 `FILE_CHANGED_AFTER_PLAN` 并保留原目录。
- 符号链接组件、跨文件系统挂载点和状态文件中的越界路径拒绝处理；`.env`、凭据、VCS 和宿主状态受保护。
- 软件 quarantine 可恢复，且不自动清空。
- 用户选择、计划批准、云端确认由 Skill 流程约束：CLI 的 `--by user`、`approve-plan`、`cloud-verified` 只是参数，Agent 理论上可以自行调用；软件 `finalize` 通过 DSH 工具执行时会额外走 DSH 审批通道（`ask`），但这不是加密级强制。
- 插件是工作流护栏，不是安全沙箱。它们降低误操作概率，但不能阻止所有 Shell 写入，也不能替代宿主沙箱、权限或用户审查。
- 仅支持本地执行主机；非本地执行主机上的工具调用不会被观察或拦截。

## 开发与验证

```bash
npm test
node --check index.js
node --check src/cli.js
npm pack --dry-run
git diff --check
```

DSH `0.4.1-alpha.1` 的验证记录见 `VALIDATION.md`。

## 目录

```text
index.js                      DSH apply 入口（事件注册 + Skill 注册）
cordis.patch.yml              DSH bundle 层
locale/                       插件显示元数据（en / zh）
icon.svg                      插件图标
skills/workspace-sentinel/    内置 Skill（经 ctx.skills.register 注册）
src/cli.js                    JSON CLI
src/core/                     路径、证据、计划、隔离、验证
src/adapters/dsh.js           DSH 事件适配
tests/                        单元与行为测试
VALIDATION.md                 验证记录
```

License: MIT
