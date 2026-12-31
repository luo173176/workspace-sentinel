# Validation Record

日期：2026-12-31

环境：Windows，DSH `0.4.1-alpha.1`（`cordis_inspect` Host `Runtime.getVersion`），Node.js v22.24.0，DSH CLI `D:\Users\luo17\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`。

这份记录只陈述实际运行过的事情。模拟测试不能替代真实宿主兼容结论。

## 0.3.0 改动（去除 DSH 版本限制）

1. 版本升至 `0.3.0`。
2. 移除 `engines.dsh` 与 `peerDependencies.@deepseek-ai/dsh`：按 `dsh-doc`，两者都不声明时插件可在任意 DSH 版本上加载；不保留 `workspace:` 或空范围。
3. 更新 README 与 `tests/dsh-manifest.test.js`：断言清单中不存在 DSH 版本门，同时保留 DSH `0.4.1-alpha.1` 作为实际适配与验证环境的说明。
4. 除清单与文档外无运行时代码改动。

### 0.3.0 验证结果（2026-12-31，本机）

- `npm test`：`tests 112`，`pass 107`，`fail 0`，`skipped 5`（跳过项同 0.2.0：4 个 Unix 专属挂载/进程组用例 + 1 个 Windows 文件符号链接权限用例）。
- `npm pack --dry-run`：打包 `dsh-workspace-sentinel-0.3.0.tgz`，共 23 个文件。
- `plugin_doctor`（dsh-clinic 0.9.3）：`pass=28 skip=8 warn=1 fail=0`，总判定 WARN（有一条警告，无失败）。`X1`、`R8` 因无 DSH peer 声明而跳过；`X2` 警告“未声明 peer，宿主对所有版本放行，兼容性完全靠自测”，与本次改动预期一致。
- 未重跑真实 headless 端到端场景；运行时逻辑与 0.2.0 相同。截至本次验证，desktop profile 中已安装的副本仍为 `0.2.0`，需重新安装本地仓库后才会生效。

## 本轮改动（0.2.0，DSH-only）

1. 删除非 DSH 宿主适配与配置（`.claude-plugin/`、`.codex-plugin/`、`hooks/`、`examples/`、`src/adapters/claude.js`、`codex.js`、`hook-common.js` 及对应测试）。
2. 重写 `src/adapters/dsh.js`，直接使用 DSH `0.4.1-alpha.1` 的真实事件与工具契约：
   - 通过 `ctx.get('sessions')`、`ctx.get('workingDirectory')` 解析 Session 与当前工作目录；支持 `realpath` 归一化（符号链接 / junction）。
   - 工具名与参数对齐当前 DSH：`write` / `edit`（`file_path`）、`apply_patch`（`input`，含 `*** Move to:` 目标）、`pwsh` / `bash`（`command`）。
   - 证据记录从 `tools/result`（emit，不等待异步监听）迁移到 `tools/post-execute`（waterfall，会被 `await`），保证下一次模型步骤调用 CLI 前证据已落盘。
   - `write` / `edit` / `apply_patch` 的记录增加基线指纹改名保护：新路径内容与 preexisting 文件相同则标记为 `preexisting`，避免把用户原文件当临时产物删除。
   - 绑定非本地执行主机（`exec.host` 存在）的调用直接跳过，文件保持 unknown。
   - 通过 `ctx.skills.register()` 注册内置 Skill（`source: 'bundled'`，`resourceBase` 为插件根目录），并把解析后的实际数据目录写入 Skill 的 `{{DATA_DIR}}` 占位符。
3. 新增 DSH 插件显示资源：`locale/en.json`、`locale/zh.json`、`icon.svg`、`package.json` 的 `exports`/`files`；版本升至 `0.2.0`。
4. 版本声明：`engines.dsh: ^0.4.1-alpha.1`（下界取运行版本）；同时声明同范围 `peerDependencies.@deepseek-ai/dsh`。当前安装的 `@deepseek-ai/dsh-app-boot` `lib/index.js` 中 `evaluatePluginCompatibility` 明确先读 `engines.dsh` 且存在时忽略 peer 依赖；`dsh-doc` 亦如此说明。
5. `src/core/software-plan.js` 的 readback 超时改用可取消的 `timers/promises` `scheduler.wait`（替代裸 `setTimeout`），行为不变。

## 静态与离线验证

### 完整测试

```bash
npm test
```

结果：`tests 112`，`pass 107`，`fail 0`，`cancelled 0`，`skipped 5`。

覆盖：DSH 适配器（事件注册、Skill 注册、scratch 写入拒绝、write/edit/apply_patch/shell 证据、改名保护、软件 finalize 审批、turn-end 默认不自动精简与显式开启、session/disposed 清理、junction 路径、非本地 host 跳过、无 session id 按根目录关联）、JSON CLI、路径安全、证据归属、产物永久删除、软件隔离恢复、计划摘要审批、云端门禁、验证失败回滚、超时进程树终止、跨挂载点拒绝、状态路径归属校验、包清单与文档。5 个跳过为 4 个 Unix-only 挂载/进程组用例与 1 个 Windows 文件符号链接权限用例。

### 语法、空白与打包

```bash
node --check index.js
node --check src/cli.js
npm pack --dry-run
git diff --check
```

结果：全部通过；tarball 包含入口、patch、`src/`、`skills/`、`locale/*.json`、`icon.svg`、README、VALIDATION、LICENSE，不包含测试目录与已删除的非 DSH 宿主文件。

### plugin_doctor（dsh-clinic）

对仓库运行 `plugin_doctor`（dsh-clinic 0.9.3）：`pass=30 fail=1 skip=6`。R 包结构、K cordis 契约全部通过（K3 定时器生命周期告警已通过改用可取消的 `scheduler.wait` 消除）；X2/X3/X5 通过；X4 因无数组 `inject` 跳过。唯一失败为 X1：该工具的宿主版本基线只到 `0.4.0-rc.1`，不包含当前运行的 `0.4.1-alpha.1`，因此对任何以 `^0.4.1-alpha.1` 为下界的诚实声明都会报“不相交”。按 `dsh-doc` 要求下界取运行版本，且已在真实 `0.4.1-alpha.1` 中完成加载与端到端验证，故不为此放宽兼容范围。

## 真实 DSH 验证（0.4.1-alpha.1）

使用临时 headless profile `ws-val`（由 `--from-default-profile headless` 创建，验证后已删除），通过 `dsh plugin --profile ws-val add <repo>` 安装本地插件。由于本机临时目录的 Windows ACL 沙箱授权失败，headless 运行时使用 `--permission-mode danger-full-access` 并加 `--patch` 叠加本地 magpie 模型路由；不涉及用户 desktop profile。

### 1. 安装与配置层

- `dsh plugin --profile ws-val add <repo>`：`+ dsh-workspace-sentinel 0.2.0 <- E:\...\workspace-sentinel`。
- `dsh --profile ws-val --dump-config`：出现 `# == dsh-workspace-sentinel` 层及 `- id: workspace-sentinel / name: dsh-workspace-sentinel` 行；未出现 `incompatible-version`。

### 2. Skill 注册与加载

真实回合调用 `tools.skill({ name: "workspace-sentinel" })`，返回：

```text
<skill_content name="workspace-sentinel">
<skill_resources>
Base directory for this skill: E:\Users\luo17\Documents\DeepSeek\projects\workspace-sentinel
...
```

模型读取到 `DATA=C:\Users\luo17\.dsh\workspace-sentinel`（插件实际解析的数据目录）。PASS。

### 3. Artifact 端到端场景

真实模型回合在临时沙箱中：加载 Skill → 运行 CLI `start --mode artifact`（不传 session，按根目录自动关联）→ `write result.txt` → 尝试 `write tmp/leak.log` → 尝试 `write notes.tmp`（根目录 `.tmp` 同样被拒绝）→ 将中间文件放入任务 scratch → `artifact-plan` → `finalize`。

实际结果：

- `tmp/leak.log` 写入被插件拒绝：`ToolCallError: Direct writes to temporary or scratch paths are disabled...`，文件未创建。
- `result.txt` 记录为 `agent-created`，`toolCallId` 为 `call_e4a3795d6c01403281959881:ptc:1`（PTC 子调用）。
- `finalize` 结果：`deleted` 为 scratch 中的 `notes.tmp`，`kept` 为 `result.txt`，`skipped` 为空；任务状态 `finalized`。
- 审计记录包含 `keep-final`、`permanent-delete`、`delete-scratch`；最终工作区只剩 `result.txt`。PASS。

### 4. 软件 finalize 审批门禁

在临时沙箱准备 `software` 任务（`keep: run.js`，`quarantine: src`，验证命令 `node run.js`，`cloud.intent: none`），CLI `software-plan` + `approve-plan` 后状态为 `plan-approved`。真实回合要求模型通过 `pwsh` 执行 CLI `finalize`：

- `tools/pre-execute` 识别已批准计划并返回 `kind: 'ask'`；headless 无审批通道，DSH 拒绝该工具调用（`ToolCallError: the user rejected tool "pwsh"`）。
- 任务保持 `plan-approved`，`src/a.js` 仍在原处。PASS（验证的是 ask → 拒绝路径；交互式批准路径未运行）。

## 未运行项与已知边界

- 交互式 Web/TUI 中“用户批准软件 finalize 后继续执行”的 `ask` 批准路径：not run —— headless 无审批应答者，仅验证了拒绝路径。
- Linux / macOS 上的真实 DSH 运行：not run —— 本机为 Windows；POSIX 进程组与挂载点逻辑由单元测试覆盖，文件符号链接用例因权限跳过。
- 非本地执行主机（`exec.host`）的真实远程调用：not run —— 适配层按设计跳过，单元测试验证其保持 unknown。
- Shell 写入仍依赖 `tools/pre-execute` 快照与 `tools/post-execute` 差异；快照忽略 `.git` / `node_modules`，缺失快照时文件保持 unknown。
- 用户选择、计划批准、云端确认仍是 Skill 流程约束；DSH 审批通道只在软件 `finalize` 通过 shell 工具执行时介入，不是加密级强制。
- 未执行 npm 发布、Git 提交或推送。
