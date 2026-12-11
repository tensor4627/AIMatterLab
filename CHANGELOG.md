# Changelog

All notable user-visible changes for the AIMatterLab DeepSeek Harness (DSH) plugin (`dsh-plugin` branch) are documented here.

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
