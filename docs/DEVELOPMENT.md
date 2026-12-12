# AIMatterLab 开发与架构文档 (DEVELOPMENT)

本文档记录 AIMatterLab 桌面应用和内置科学计算模块的实现架构，与纯产品视角的 [SPEC.md](../SPEC.md) 分离维护。[不变量和回归检查](INVARIANTS.md) 按产品要求列出反例、修复依据和验证范围。

## 1. 桌面运行环境与 UI 插槽

- **桌面入口** [main.cjs](../desktop/main.cjs) 管理单实例、沙箱窗口、菜单、加载与错误重试。[host.cjs](../desktop/host.cjs) 用随包 Node 启动 DSH 的原生 Web 服务，在本机回环地址申请动态端口。主进程交换启动凭据，确认科学计算接口就绪后加载无令牌的页面。主进程退出时通过 IPC 关闭服务。
- **桌面更新** [更新服务](../desktop/updates.cjs) 按 DSH 桌面端的普通更新流程调度检查、下载和确认安装。[版本筛选与校验](../desktop/update-feed.cjs) 只处理 Full 正式标签。[主进程](../desktop/desktop-updates.cjs) 隔离更新请求，通过受限的 preload 接口向通用设置和侧栏同步状态。见[发布与差分验收](DESKTOP-UPDATES.md)。
- **独立构建** [stage-runtime.mjs](../tools/stage-runtime.mjs) 按 [运行时锁文件](../runtime/pnpm-lock.yaml) 复制 Windows x64 依赖，内置 Node、ConPTY、科学计算模块和手册，生成许可清单与关键文件摘要。原生 CLI 和服务保留在文件系统中，Electron 壳打包进 ASAR。
- **插件边界** Full 在构建时将本分支编译后的插件写入应用运行目录，并把它登记到 DSH 安装依赖中。安装依赖优先于用户配置目录中的同名插件。集成 `dsh-plugin` 的新版本时按正式标签合并源码，保留 Full 的通用设置、终端依赖解析和独立数据目录，再生成新版桌面包。
- **终端退出** Windows x64 的 `@lydell/node-pty` 1.2.0-beta.14 在子进程自然结束后可能保留读取线程。组装时只在应用副本的输出套接字关闭后调用原生 `dispose()`。升级时重查此项。[终端测试](../tools/smoke-terminal.cjs) 使用实际的 `useConptyDll` 模式，要求子进程输出正确，父进程自行退出。
- **界面定制** [brand-runtime.mjs](../tools/brand-runtime.mjs) 与 [product-navigation.mjs](../tools/product-navigation.mjs) 只处理构建目录内的 DSH 0.2.2-rc.1 运行时副本，修改前端、会话导出文件名和配置默认值。匹配失败会停止构建。升级时先复核页面和插槽，保留原生模型、会话及配置读写服务。
- **数据共享** `desktop/host.cjs` 关闭原生 OpenTelemetry 导出。全新配置在 `dsh-base/cordis.patch.yml` 分别关闭 `session-log-deepseek` 和 `plugin-package-inventory-deepseek` 的附加字段。原生设置可明确开启会话日志，已有用户配置优先。模型请求、工具和网络搜索仍按所选服务的正常协议工作。
- **Cordis 宿主挂载**：[cordis.patch.yml](../cordis.patch.yml) 注入 `aimatterlab-host`，[src/host/index.ts](../src/host/index.ts) 懒初始化核心服务并在 `dispose` 时清理定时器、终端与数据库连接。
- **客户端单文件打包**：[tools/build-client.mjs](../tools/build-client.mjs) 通过 `tsconfig.client.json` 编译 `src/client/`，并将模块与内联的 `@xterm/xterm`、`@xterm/addon-fit`、`xterm.css` 一起打包为 `dist/client/client.js`，通过 `window.__ModuleLoader__.load({ id: 'aimatterlab', ... })` 挂载。
- **DSH UI Slots 映射**：
  - `sidebar.panellist` 与 `main` 挂载「科学工作台」，展示手册、工具模板与作业和连接入口。
  - `settings.section` 与 `settings.section.icon` 注册全局「科学计算」。子智能体、Agent 循环、终端和网页搜索直接使用原生表单与保存逻辑。
  - `conversation.view`：注册 `流程`（`aimlab-flow`）、`作业`（`aimlab-jobs`）、`连接`（`aimlab-connections`）三个可切换页签。
  - `conversation.input.left` 只注册一个 AIMatterLab 开关。按 `sessionId` 挂载组件，关闭时显示白底，启用时按当前会话的流程和作业显示状态。状态优先级见 [SPEC 第 4 节](../SPEC.md) 和 [composer-pill-state.ts](../src/client/composer-pill-state.ts)。
  - `conversation.input.dock` + `:has([data-aml-session-view])` CSS 规则（[src/client/styles.ts](../src/client/styles.ts)）：自动收起宿主左侧会话栏，并将底部对话输入区保持为默认缩进的悬停展开条。
- **会话同步** [composer-pill.ts](../src/client/composer-pill.ts) 通过 `GET/POST /aimlab/mode` 读写模式，启用后从 `GET /aimlab/activity` 读取该会话的流程和流程作业。这两个接口要求宿主确认访问者为所有者。写入回执不明时先回读模式。
- **事件与快照** 所有视图共用 `/aimlab/events` 事件流，`mode.updated` 只发给所有者。切换会话时取消旧请求。连接恢复时重新取快照，按 `eventSequence` 补入快照之后的变更。全局作业列表独立于底栏的会话筛选。
- **可视化** [dag-canvas.ts](../src/client/dag-canvas.ts) 使用 SVG 和 DOM 渲染流程编辑、折叠小图和作业状态。源文件使用等宽文本编辑器，曲线使用 SVG，内置终端按需实例化 `xterm.js`。

## 2. 持久化存储模型 (`node:sqlite`)

[src/storage/db.ts](../src/storage/db.ts) 使用 Node >= 24.9 内置 `node:sqlite`（WAL 模式）。桌面端将 `AIMLAB_DATA_DIR` 指向 `%APPDATA%\AIMatterLab Full\science`。单独运行模块且未指定路径时回退到 `~/.aimatterlab-full/science`。

1. **`resources` 表** 保存本机及 SSH 资源配置、工具环境绑定（`toolEnvs`）、探测超时（`probeTimeoutSeconds`）和调度默认值（`schedulerDefaults`）。分区、队列、账户等由对应资源提供，`defaultResourceId` 只指定默认资源。
2. **`workflows` 表**：按会话索引的计算流程图、节点、边、参数分层、确定形式文件索引与批注（单行 JSON 原子读写）。
3. **`jobs` 表**：全局作业记录、提交标识 `attemptId`、节点状态快照、未查看/异常处理状态及提交时间。
4. **`pending_job_stops` 表** 按资源保存待停止的作业号、提交标识、未确认的尝试及最近一次错误。删除面板记录后仍可继续处理。
5. **`session_modes` 表** 以 `session_id` 为主键，手动关闭或开启后按会话保存选择。Full 0.1.18 起，[桌面宿主](../desktop/host.cjs) 在内置服务进程设置 `AIMLAB_DEFAULT_MODE=1`。[数据库](../src/storage/db.ts) 在实例创建时读取此值，仅在该会话没有记录时使用。独立插件未设置此变量时默认关闭。旧版 Full 关闭时删除记录，无法区分手动关闭和从未设置，升级后这两类会话均默认开启。
6. **`settings.json` 和 `tools.json`** 分别保存全局设置与自定义工具模板。

[job-sort.ts](../src/shared/job-sort.ts) 统一前后端的作业排序与删除判断。删除时检查作业及其所有节点，任一节点仍可能执行（含 `unknown`）就需要处理停止请求。

- **Tier 0（置顶）**：未查看的已完成作业（`completed && needsAttention && !lastViewedAt`）或未处理的异常作业（`(failed | unknown) && !errorHandled`），异常优先于完成。
- **Tier 1（中段）**：`pending` / `submitting` / `queued` / `running` / `partial_failed`。
- **Tier 2（底部）**：已查看的已完成作业、已处理的异常作业（`errorHandled === true`）及 `cancelled`。
- 置顶层内先区分异常与完成，再按 `submittedAt` 倒序排列。其余层内按 `submittedAt` 倒序排列。`notifyOnJobDone` 控制 `job.alert` 弹窗，关闭后仍保存作业状态和待处理标记。

## 3. 确定形式落盘与双向同步引擎

- **工作区落盘约定**：每个计算流程的确定形式文件落盘在 `<workspaceRoot>/.aimatterlab/workflows/<workflowId>/nodes/<nodeId>/` 下，含路径逃逸校验（`safeResolveContained`）。
- **流程图** [dag-layout.ts](../src/client/dag-layout.ts) 只计算显示位置。紫色工具、黄色用户输入、蓝色中间产物和绿色目标输出独立于状态点。端口 `role` 可取 `user_input`、`intermediate`、`target`、`auxiliary`。无显式标记时，从未连接的非可选输入、具名交接和终态节点声明的输出推断。每个新作业在 `nodes[].ports` 保留提交时的端口，旧作业沿用其输出名和已有依赖。聚合连线与筛选异常分支不改变执行依赖。
- **节点状态** 提交时将修订号写入 `JobRecord.workflowRevision`。流程主图与小图通过 `selectRevisionJob` 按会话、流程、修订匹配最近一次提交，作业图直接读取所选记录。旧记录缺少修订号时仅在作业图展示。水位取自每个节点的状态，复用 `job.updated` 事件，无额外轮询。减少动态效果时保留静态水位，高对比度模式保留状态文字。
- **差异预览** [param-review.ts](../src/client/param-review.ts) 与写盘共用绑定函数。在同一份草稿中按绑定文件版本读取一次，显示修改前后的值和行号。冲突、过大文件或截断都应明确提示。
- **双规则解析器** [src/shared/param-bindings.ts](../src/shared/param-bindings.ts)
  - `json_path`：原生 `JSON.parse` / `JSON.stringify` 按点分及下标路径定向读写。
  - `line_regex`：按行正则精准替换或读取标量指令（如 GPUMD `run.in` / `nep.in`）；自动跳过以 `#` 开头的注释行（除非规则本身以 `#` 开头匹配 `#SBATCH` / `#BSUB` 调度指令），保留所有用户注释与未映射指令。
- **保存与冲突** 参数草稿按流程和节点隔离。保存时用 `expectedValues` 比较用户开始编辑时的参数值，防止旧草稿覆盖新值。点击「保存并同步文件」后，[WorkflowService](../src/workflows/service.ts) 按文件路径合并改动，检查 SHA-256，暂存并逐个替换。持久化失败时还原已经替换的文件。若还原期间发现再次修改，保留可用备份并报告错误。
- **源文件反向同步** 直接编辑文件时，客户端提交读取时的 `expectedSha256`。保存成功后重新解析参数。遇到 `409 FILE_CONFLICT` 时，用户可通过「重新加载磁盘最新内容」调用 `POST /aimlab/workflows/sync`，核对后再保存。

## 4. 作业提交、依赖与恢复

[JobService](../src/jobs/service.ts) 在本机维护作业与停止请求。远程调度器或独立进程负责执行已经提交的任务。尚未交给调度器的跨资源后续节点依赖宿主推进。

- **同集群 DAG 批量提交** [scripts.ts](../src/jobs/scripts.ts) 按拓扑顺序组装提交命令，保留调度器的原生依赖。
  - **Slurm**：生成带 `#SBATCH --comment=aimlab:<attemptId>` 的脚本，通过单条复合 SSH 命令按拓扑序提交并使用 `--dependency=afterok:<parentIds>` 串联。
  - **LSF**：生成带 `#BSUB -J aimlab_<attemptId>` 的脚本，使用 `bsub -w "done(<id1>) && done(<id2>)"` 串联。
- **Slurm 选项** `schedulerDefaults.qos` 和 `schedulerDefaults.slurmOptions` 保存资源默认配置。`aimlab_job(action="submit")` 和 `POST /aimlab/jobs/submit` 支持顶层 `qos` 与 `slurmOptions`，按键覆盖资源默认值，随作业记录保存。示例 `{"qos":"high","slurmOptions":{"constraint":"a100","exclusive":true}}`。生成的 `#SBATCH` 指令位于首条脚本命令之前。[slurm.ts](../src/shared/slurm.ts) 校验长选项名、单个参数值和无值开关，拒绝覆盖提交回执、身份、依赖和日志等保留项。只有 Slurm 节点使用这些参数。具体 QoS 名称与授权以集群配置为准。
- **部分失败** 在作业节点中保留提交时的 `parentNodeIds`，同时保存 `flowEdges`、节点命令和验证配置。旧记录只能从同会话的关联流程补全依赖。作业图以提交时的边为准。已有失败节点时，仍在运行或提交的分支、所有上游均完成的等待或排队节点，均可让作业保持 `partial_failed`。被失败上游阻塞的排队节点仍要跟踪，不能单凭其存在判定可推进。有未核实回执且无可推进分支时保留 `unknown`，否则归为 `failed`。出现新异常或最终转为失败后重新标记待处理。
- **直接执行与退出记录** 本机启动独立进程，普通 SSH 使用 `nohup`。Bash 包装脚本通过退出钩子写入 `.aimlab-exit.json`，Windows 由独立的 [Node 进程](../src/jobs/windows-runner.ts) 等待 PowerShell 结束，并通过临时文件改名写入退出记录。自定义工作目录与插件脚本、日志、回执分开。SSH 自定义任务在同一条 tar 流中打包工作目录与启动脚本，不向源目录写脚本。读取时按节点的 `attemptId` 匹配，避免误用上次重试的回执。
- **输入与工具环境** 提交前核对每个确定形式文件的位置和 SHA-256，直接把已核对的字节写到作业目录，磁盘内容有变动时提示重新加载。执行时加载资源工具绑定中的 `variables` 和 `envActivate`。可执行文件路径用于记录与探测，节点的 `command` 决定实际执行内容。
- **产物交接** 对声明 `artifactName` 的边，同一远端资源在下游命令运行前检查并链接上游文件。本机上游复制到下游本地目录。跨远程资源时，先经上游连接下载到下游的本地暂存目录，再经下游连接上传。准备失败的节点停止派发。
- **科学验证边界** 设置 `biasValidation.required=true` 时，须同时提供 `biasValidation.command`。Bash 子进程或 Windows PowerShell 独立验证脚本在目标环境中先执行该命令。缺少命令会阻止派发，非零退出会阻止主计算。验证程序负责实际加载产物并核对指定后端，插件只能确认命令退出状态。
- **提交回执与重试** 在调用提交命令前持久化 `attemptId` 和提交状态。准备或上传失败记为 `failed`，提示未调用调度提交。已发出提交命令但缺少可靠回执，或重启后发现未确认的提交，记为 `unknown`。重试要求节点明确失败、上游完成，且没有并发提交、待确认的取消请求或仍引用旧作业号的活跃下游。调度器输出中的提示可以出现在最终 JSON 回执之前。多份回执或无有效作业号时先核对。
- **取消与删除** 取消保留面板记录，等待停止确认时显示「取消待确认」。删除会移除面板记录，可能仍在执行的作业另存停止请求。后台按资源处理这些请求，断线后等待重连，收到停止确认后移除待办。两种操作都会阻止后续节点继续派发。
- **恢复与核对** 插件启动或 SSH 重连时恢复巡检，重连时只刷新对应资源。`/aimlab recover` 调用 `pollOnce()`，处理待停止请求并刷新 `queued` 和 `running` 节点。仅对已保存依赖且从未提交的 `pending` 节点恢复派发，要求上游完成、所需连接就绪。跳过正在批量上传或提交的作业。普通的 `unknown` 提交需在「作业」中点击「查询队列与退出记录 (不重提)」，或调用 `aimlab_job(action="control", controlAction="reconcile", jobId=…)`。取消待确认时使用「查询停止状态」。
- **轮询与抽样** 后台查询只使用已建立的 SSH 连接，按资源合并并避免重叠。运行中至少间隔 15 秒，仅排队时至少 30 秒，均尊重更长的用户设置。请求加入随机延迟，失败后退避。Slurm 仅对 `squeue` 缺失的作业号查询 `sacct`。远端日志读取尾部，曲线默认以 500 个点为抽样目标。

## 5. 跨平台 SSH 复用与内置终端

- **自动传输路由**（[src/ssh/transport.ts](../src/ssh/transport.ts)）：
  - **Linux / macOS**：原生 OpenSSH `ControlMaster=yes` + `0700` 私有 socket 目录。
  - **Windows 的可选 ControlMaster 路径** 在支持的 WSL2 环境中，可通过 `wsl.exe -- ssh` 使用 Linux OpenSSH，套接字位于 WSL 的 `/tmp`。WSL1 不在支持范围内。
  - **原生 Windows** 无需安装 WSL。在「连接 → 编辑」勾选「在 Windows 上使用原生 OpenSSH」或开启「堡垒机菜单模式」即可使用 `win_relay`。原生终端组件通过 ConPTY 启动 `ssh.exe`。进入目标 Shell 后点击「确认登录（转交连接）」，在已认证通道上启动远程 Python 中继。命令、轮询、终端和传输共享这条连接。
- **登录和保活** 同一宿主进程内，原生 Relay 按已配置的直连地址或首跳跳板机的主机名和端口限制并发登录。失败后按 15、30、60、120 秒退避，手动取消登录后等待 3 秒。近 30 秒收到有效响应时复用存活结果，并发检查合并为一次。中继每 45 秒检查空闲情况，保活使用现有连接。
- **集群探测** [probe.ts](../src/ssh/probe.ts) 在首次连接或迁移旧版探测缓存时执行 `basic`，先查主机名、调度器及全部队列。手动探测和 `aimlab_ssh(action="probe")` 默认执行 `full`，额外查询 GPU、PATH、模块和 Conda。通过 `executables` 追加命令名。每项独立计时，默认 60 秒，可按资源设置为 1 到 600 秒。查询复用已有会话，同一资源的并发请求共用基础结果。先发布队列，再更新环境。失败项写入 `warnings` 并标明缓存来源。连接身份变化或资源删除后丢弃旧结果。探测结果不覆盖用户选择的作业系统。未加载到当前非交互 Shell 的模块或命令可能不会出现。
- **文件传输** 同一 Relay 资源的传输依次执行。队列绑定发起时的会话和连接配置，断开或切换身份后拒绝旧请求。单文件双向传输检查偏移和摘要，校验通过后替换目标。上传目录时本机 `tar` 生成归档，确认打包完成并收到传输回执后，在远端校验压缩流和归档目录再解包。下载接口按单文件处理。
  - **Windows 目录上传** 创建 `tar` 子进程后立即用 `pipeline` 将标准输出接到支持背压的 `PassThrough`，避免等待远端 `fput` 时丢失打包数据。发送 `fend` 前检查打包退出状态和实际输出字节数，拒绝空归档及与远端确认长度不符的流。
  - **Windows 传输进度** `POST /aimlab/ssh/transfer` 的 `Accept: application/x-ndjson` 在同一响应内返回进度与最终回执，默认接口仍返回单份 JSON。上传按远端确认偏移计数，下载按本地成功写入计数。目录上传显示压缩流累计字节和速度。只在收到最终成功回执后显示完成。缺回执时核对目标，客户端不会自动补发请求。
- **内置终端**：Windows 原生 SSH 登录使用 ConPTY。终端输出按 16 毫秒合帧，通过 `/aimlab/events` 推送至前端。

## 6. Agent 工具、运行时准则与常用命令

- **会话指引** [宿主入口](../src/host/index.ts) 和输入框下方的开关使用同一会话状态。启用时通过 `systemPrompt.context`（兼容 `section`）添加计算任务指引和运行态摘要。用户与项目的指令文件由 DSH 加载，发布包不携带仓库的 `AGENTS.md`。详细流程规则见 [aimlab-core](../skills/aimlab-core/SKILL.md)。关闭后保留历史消息、人工命令、面板操作与后台监视。
- **会话隔离** 工具和手册只对已启用的会话可见。读取手册或执行工具前再次检查会话，缺少会话时拒绝执行。开关变化和手册保存后调用 `control.invalidate()` 刷新目录。回归时在同一工作区新建两个会话，关闭其中一个，重启后核对各自的按钮、提示词、工具与手册。
- **消息发送** 发送批注或请求作业诊断前核对目标会话状态。关闭或状态无法确认时不发送。批注先保存为 `open`，收到发送确认后才调用 `POST /aimlab/workflows/annotation-sent` 标记，已解决的批注不会被重新打开。
- **Agent 工具** 由 [tools.ts](../src/host/tools.ts) 注册。
  - `aimlab_workflow`（`get` / `upsert` / `sync_file` / `list_tools` / `save_tool`）
  - `aimlab_job`（`submit` / `list` / `inspect` / `control` / `delete`），其中 `control` 支持 `cancel`、`ack_error`、`retry` 和 `reconcile`。
  - `aimlab_ssh`（`status` / `exec` / `transfer` / `bind_env` / `probe` / `save_skill`）。
- **内置手册** `skills/` 提供 `aimlab-core`、`aimlab-onboarding`、`gpumd`、`pygas`、`pydyn`、`mlip-training` 和 `hpc-schedulers`。用户保存的手册位于数据目录的 `skills/` 下。
- **斜杠命令** `/aimlab [status | resources | jobs | recover | help]`。`recover` 的范围见第 4 节。
- **构建与打包** 参见 [README](../README.md#从源码构建)。[成品验收入口](../tools/pack-release.mjs) 检查应用目录和 NSIS 内嵌内容，按文件清单解压到独立目录，逐文件核对 SHA-256。随后运行 ConPTY、桌面交互、设置导航、模型与流程、启动重试和服务退出测试。桌面测试使用临时用户目录与本机模拟模型服务。
