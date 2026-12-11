# AIMatterLab 开发与架构文档 (DEVELOPMENT)

本文档记录 AIMatterLab 作为 DeepSeek Harness（DSH）插件的具体工程实现架构，与纯产品视角的 [SPEC.md](../SPEC.md) 分离维护。

## 1. DSH 插件形态与 UI 插槽架构

- **插件分发形态**：单一跨平台（Windows / macOS / Linux）Node ESM + Browser 客户端 `.tgz` 包（对标 DSH 原生插件范式如 CodeRuler，零生产期原生编译依赖）。
- **Cordis 宿主挂载**：[cordis.patch.yml](../cordis.patch.yml) 注入 `aimatterlab-host`，[src/host/index.ts](../src/host/index.ts) 懒初始化核心服务并在 `dispose` 时清理定时器、终端与数据库连接。
- **客户端单文件打包**：[tools/build-client.mjs](../tools/build-client.mjs) 通过 `tsconfig.client.json` 编译 `src/client/`，并将模块与内联的 `@xterm/xterm`、`@xterm/addon-fit`、`xterm.css` 一起打包为 `dist/client/client.js`，通过 `window.__ModuleLoader__.load({ id: 'aimatterlab', ... })` 挂载。
- **DSH UI Slots 映射**：
  - `sidebar.panellist`（`id: 'aimatterlab'`）与 `main`（`key: 'aimatterlab'`）：侧边栏插件区专门条目及控制中心。
  - `plugins.bundle.config`（`key: 'aimatterlab'`）：DSH 插件管理页内嵌配置卡。
  - `conversation.view`：注册 `流程`（`aimlab-flow`）、`作业`（`aimlab-jobs`）、`连接`（`aimlab-connections`）三个可切换页签。
  - `conversation.input.dock` + `:has([data-aml-session-view])` CSS 规则（[src/client/styles.ts](../src/client/styles.ts)）：自动收起宿主左侧会话栏，并将底部对话输入区保持为默认缩进的悬停展开条。
- **轻量零重型前端策略**：不引入 Monaco、ECharts、React Flow 等重型库；使用纯 SVG + DOM 实现可缩放/可收起小图的 [dag-canvas.ts](../src/client/dag-canvas.ts)（编辑态/小图态/作业状态三合一）、原生等宽源文件直编器、轻量 SVG 折线图、完成/异常 Toast 通知条（响应 `job.alert` 与 `notifyOnJobDone`），以及按需实例化的 `xterm.js` 终端。

## 2. 持久化存储模型 (`node:sqlite`)

[src/storage/db.ts](../src/storage/db.ts) 使用 Node >= 24.9 内置 `node:sqlite`（WAL 模式），数据目录默认为 `~/.dsh/plugin-data/aimatterlab`（支持 `AIMLAB_DATA_DIR` 覆盖）：

1. **`resources` 表**：本机及 SSH 计算资源配置与工具环境绑定（`toolEnvs`），支持单资源调度默认参数（分区/队列/GPU）并回退至全局设置。
2. **`workflows` 表**：按会话索引的计算流程图、节点、边、参数分层、确定形式文件索引与批注（单行 JSON 原子读写）。
3. **`jobs` 表**：全局作业记录、提交标识 `attemptId`、节点状态快照、未查看/异常处理状态及提交时间。
4. **`settings.json` / `tools.json`**：插件全局设置与用户/Agent 保存的可复用工具模板。

作业面板三级排序（共享于 [src/shared/job-sort.ts](../src/shared/job-sort.ts)，服务端与客户端共用单一实现）：
- **Tier 0（置顶）**：未查看的已完成作业（`completed && needsAttention && !lastViewedAt`）或未处理的异常作业（`(failed | unknown) && !errorHandled`），异常优先于完成。
- **Tier 1（中段）**：`pending` / `submitting` / `queued` / `running`。
- **Tier 2（底部）**：已查看的已完成作业、已处理的异常作业（`errorHandled === true`）及 `cancelled`。
- 同级内按 `submittedAt` 倒序（最新提交在前）。

## 3. 确定形式落盘与双向同步引擎

- **工作区落盘约定**：每个计算流程的确定形式文件落盘在 `<workspaceRoot>/.aimatterlab/workflows/<workflowId>/nodes/<nodeId>/` 下，含路径逃逸校验（`safeResolveContained`）。
- **双规则解析器**（[src/workflows/concrete-sync.ts](../src/workflows/concrete-sync.ts)）：
  - `json_path`：原生 `JSON.parse` / `JSON.stringify` 按点分及下标路径定向读写。
  - `line_regex`：按行正则精准替换或读取标量指令（如 GPUMD `run.in` / `nep.in`）；自动跳过以 `#` 开头的注释行（除非规则本身以 `#` 开头匹配 `#SBATCH` / `#BSUB` 调度指令），保留所有用户注释与未映射指令。
- **SHA-256 乐观并发保护**：每次从表单保存或直接编辑确定形式源文件时校验磁盘文件 `sha256`；若磁盘已被外部或 Agent 修改则抛出 `FileConflictError`（HTTP `409 FILE_CONFLICT`），前端展示冲突提示与「重新加载磁盘最新内容」入口（调用 `POST /aimlab/workflows/sync`）。

## 4. 零远端 Worker 的作业提交、依赖链与监视

不部署或升级任何远端常驻守护进程，全部由本地宿主与原生调度机制协作完成：

- **同集群 DAG 一次批量提交**（[src/jobs/scripts.ts](../src/jobs/scripts.ts)）：
  - **Slurm**：生成带 `#SBATCH --comment=aimlab:<attemptId>` 的脚本，通过单条复合 SSH 命令按拓扑序提交并使用 `--dependency=afterok:<parentIds>` 串联。
  - **LSF**：生成带 `#BSUB -J aimlab_<attemptId>` 的脚本，使用 `bsub -w "done(<id1>) && done(<id2>)"` 串联。
  - **本机 / 普通 SSH**：使用脱离进程（`detached: true` / `nohup ... &`）执行。
- **退出自证与产物交接**：每个包装脚本内置 5 行 `trap` 尾钩，退出时向作业目录写入 `.aimlab-exit.json`；若节点声明偏置校验或显式 AOTI，则在主命令前注入目标环境验证步骤并在不兼容时以非零退出码直接失败。DAG 边声明了 `artifactName` 时，同资源下游节点自动在运行前软链上游产物，跨资源由本地宿主自动复制或流式传输接力。
- **防重提、离线恢复与断线补齐**（[src/jobs/service.ts](../src/jobs/service.ts)）：
  - 提交前先持久化唯一 `attemptId` 与 `submitting` 状态；回执丢失记为 `unknown`，通过 `parseReconcileOutput` 查询调度器中的 `aimlab:<attemptId>` 记录与 `.aimlab-exit.json` 退出文件以查明真实状态，严禁自动重提。
  - 插件宿主启动时若本地数据库存在，非阻塞启动恢复巡检（`pollOnce` + `startMonitor`），自动接续客户端关闭期间仍在运行的本地或远程作业。
  - 交互式 2FA SSH 断开时静默暂停该资源轮询并保留 `lastObservedAt`；当用户在终端完成重新认证并触发 `ssh.status = connected` 时，`onResourceReconnected` 自动查询并恢复 `unknown` 任务的真实状态，并立即执行全量状态同步。
- **单连接合并轮询与远端抽样**：同一集群多个活跃作业合并为一条 `squeue` + `sacct` + `.aimlab-exit.json`（或 `bjobs`）查询；大日志只读 `tail -n`，数值曲线在远端通过 `awk` 均匀抽样至最多 500 点再回传渲染 SVG。

## 5. 跨平台 SSH 复用与内置终端

- **自动传输路由**（[src/ssh/transport.ts](../src/ssh/transport.ts)）：
  - **Linux / macOS**：原生 OpenSSH `ControlMaster=yes` + `0700` 私有 socket 目录。
  - **Windows（已安装 WSL2）**：通过 `wsl.exe -- ssh` 调用 WSL 内原生 Linux `ControlMaster`（socket 置于 WSL `/tmp`）。
  - **Windows（无 WSL 纯 Windows 兼容）**：自动降级为 [src/ssh/win-relay.ts](../src/ssh/win-relay.ts)，在内置终端完成一次 2FA 登录后启动单连接复用 Relay，对外提供一致的 `exec`、`transfer` 与复用 shell 能力。
- **流式传输与 PTY 合帧**：目录传输采用单通道 `tar czf - | ssh ... tar xzf -`；[src/ssh/terminal.ts](../src/ssh/terminal.ts) 优先加载 `@lydell/node-pty`（缺失时降级 Python PTY/pipe），终端输出按 16ms 合帧后通过单一 `/aimlab/events` SSE 长连接推送至前端。

## 6. Agent 工具、运行时准则与常用命令

- **运行时准则**：[AGENTS.md](../AGENTS.md) 随包分发并作为静态前缀注入 `systemPrompt`，约束 Agent 严格基于 `SPEC.md`、`docs/DEVELOPMENT.md` 与工具手册交流，禁止生造词汇或臆造参数/功能。
- **3 个高内聚工具**（[src/host/tools.ts](../src/host/tools.ts)）：
  - `aimlab_workflow`（`get` / `upsert` / `sync_file` / `list_tools` / `save_tool`）
  - `aimlab_job`（`submit` / `list` / `inspect` / `control`）
  - `aimlab_ssh`（`status` / `exec` / `transfer` / `bind_env`）
- **内置科学技能**（`skills/`）：`aimlab-core`、`gpumd`、`pygas`、`pydyn`、`mlip-training`、`hpc-schedulers`。
- **人类斜杠命令**：`/aimlab [status | resources | jobs | recover | help]`。
- **构建与打包**：
  ```sh
  pnpm install
  pnpm run typecheck
  pnpm run build
  pnpm test
  pnpm run pack:release
  ```
