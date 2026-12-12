# Changelog

## 0.1.18 桌面版 · dsh-full

- Full 在未设置模式的会话中默认启用 AIMatterLab 科学计算提示词，输入框下方的按钮同步开启。手动关闭后，该会话重启仍保持关闭。独立 DSH 插件仍默认关闭。
- 从 Full 0.1.17 或更早版本升级时，原先关闭但没有保存关闭标记的会话会默认开启，按需在该会话中重新关闭即可。
- 集成 `dsh-v0.1.17` 的会话隔离修复。关闭后不再向模型附加科学计算工具和手册，保留历史对话和后台作业。模式关闭或状态未确认时，批注只保存，作业诊断请求不会发送。
- 修复 Windows 短路径可能导致的启动页加载失败、科学计算插件未加载和原生设置无法保存。
- 修复 Windows 原生 SSH 目录上传偶发空归档的问题，提交前核对本机打包与远端接收的字节数。

## 0.1.17 桌面版 · dsh-full · 2026-12-12

- 将版本、更新进度、取消和重试操作放入通用设置。帮助菜单可直接检查更新，侧栏在有新版本或待安装时显示提示。
- 修复了首页刚出现时打开设置可能被登录引导自动关闭的问题。手动登录入口保留。
- 安装版使用 electron-updater 和 NSIS，优先复用旧安装包并下载变化的块。确认重启后再次校验安装包，再关闭本地服务。免安装版打开对应的正式发布页。
- 仅检查 Full 正式版。构建流程生成并核对 `latest.yml` 和 `.exe.blockmap`。从 0.1.16 需手动安装一次，详见[更新说明](docs/DESKTOP-UPDATES.md)。

## 0.1.16 桌面版 · dsh-full · 2026-12-12

- 提供独立 Windows x64 应用和安装程序，内置科学计算模块、DSH、Node.js 和原生终端组件。应用使用独立的数据目录。
- 增加 AIMatterLab 首页和科学工作台。科学计算、模型、子智能体、Agent 循环、终端和网页搜索共用全局设置窗口。
- 全新配置默认关闭额外会话日志及插件清单共享。会话 ZIP 导出文件名以 `aimatterlab-session-` 开头。
- 支持在本地服务中断后从错误页重新连接。修复 Windows 终端断开后读取线程未释放的问题。
- 合入插件 0.1.16 的流程动画和修订匹配规则。更新首用引导，保留模型提供商原名和第三方许可。

## 以下为 dsh-plugin 的版本记录

## [0.1.16] - 2026-12-12 (AIMatterLab-dsh)

- 流程图恢复纯色底，浅色主题下为白底，选中节点显示蓝框。运行时绿色水位升至一半并轻微起伏，完成后填满绿色，失败或状态未知时显示红底。半满只表示正在运行，开启「减少动态效果」后水位静止。
- 流程主图和小图显示当前会话、当前修订最近一次提交的节点状态。旧版作业没有修订记录，仍可在「作业」中查看。

## [0.1.15] - 2026-12-12 (AIMatterLab-dsh)

- 流程图以紫色标记工具、黄色标记用户输入、蓝色标记重要中间产物、绿色标记目标输出。跨层连线绕开节点，密集分支对齐标签，支持搜索节点和筛选异常分支。
- 修复目标条未随对话栏收起的问题。改善明暗主题、窄窗、字体、键盘焦点和动效，增加手册与模板筛选以及终端字号预览。
- 保存前可核对参数、绑定文件和行级差异。科学曲线支持悬停及键盘读数，缺失测量值处断线显示。
- 作业面板区分部分失败与整体失败，保留仍在运行或可继续推进的分支。支持 Slurm QoS 和附加调度选项。
- 集群探测按阶段计时，先返回调度器和队列，再按需探测环境。解除队列和模块数量截断，支持按资源设置探测超时。
- Windows 原生 SSH 传输显示已确认字节数和平均速度，总量已知时显示百分比。进度复用原有请求。增加资源筛选和终端资源标识。
- 项目和用户的 AGENTS.md 由 DSH 加载。插件包不再附带仓库的 AGENTS.md，按会话开关补充计算任务指引。

## [0.1.14] - 2026-12-11 (AIMatterLab-dsh)

- 底栏 AIMatterLab 按钮可按会话启用或关闭模式，并显示计算流程的待运行、运行、异常和完成状态。连接与作业入口仍可从会话页签打开。
- 新增使用 Windows 原生 OpenSSH 的连接选项。命令、轮询和传输复用已认证连接，同一入口的登录请求限并发，失败后退避。
- 同一原生 Relay 连接上的传输依次执行。单文件省去单独的目标探测，目录上传在解包前校验归档。断开或更改连接时取消相关排队传输。

## [0.1.13] - 2026-12-11 (AIMatterLab-dsh)

- 基于 `0.1.11` 重修 SSH 登录、连接复用和传输。合并同资源密钥建连，失败后退避；Windows SSH 使用 ConPTY，WSL 转换 Windows 私钥路径。
- 按资源合并和错开后台查询。排队作业降频，断线时暂停主动认证，Slurm 仅查询缺失作业的历史记录。
- 校验中继分帧和目录归档，文件先写入临时目标再替换。跨资源产物经本机暂存，缺少上游文件时阻止下游提交。
- 区分上传失败和未知提交，持久化待确认的停止请求，继续监视仍在运行的节点，并修复 Windows 本地退出回执。
- 保留终端的初始提示和退出状态。隔离会话状态与流程草稿，多文件参数保存失败时恢复已改写的内容。

## [0.1.11] - 2026-12-11 (AIMatterLab-dsh)

- **Workflow Visualization & Concrete-Form Sync (`流程`)**: Interactive DAG canvas with graph collapse to horizontal parameter grid overview, Tier 1/Tier 2 parameter panels, SHA-256 guarded concrete file editing with bidirectional disk sync, and node/param/graph annotations sent back to the session agent.
- **Global Job Panel & Thorough Background Deletion (`作业`)**: Cross-session 3-tier job queue (`未查看完成/异常 → 进行中 → 已查看/已处理`), local / SSH direct / Slurm (`--dependency=afterok`) / LSF (`-w done`) execution, log tail + SVG curve preview, confirmation modal warning before deleting active/unknown jobs, and persistent SQLite-backed background stop commands (`scancel` / `bkill` / process tree + `aimlab:<attemptId>` sweep) that automatically finish on SSH reconnect.
- **Multi-SSH Multiplexing & Bastion Handoff (`连接`)**: OpenSSH `ControlMaster` (POSIX/WSL2) and pure-Windows/bastion `win_relay` with embedded `xterm.js` tabs, one-time manual 2FA login reuse, explicit 「确认登录（转交连接）」 bastion-menu handoff, coalesced keepalive pings, non-blocking PTY/relay queues, and SFTP / streaming binary file transfer.
- **First-Login Cluster & Tool Discovery + Bundled Skills**: Post-login scheduler/queue/GPU/tool probing (`aimlab_ssh(probe/save_skill)`), 7 bundled skills (`aimlab-core`, `aimlab-onboarding`, `gpumd`, `pygas`, `pydyn`, `mlip-training`, `hpc-schedulers`), and sidebar Control Center settings (UI/terminal font size sliders, default flow layout, log tail line count).
