# Changelog

All notable user-visible changes for the AIMatterLab DeepSeek Harness (DSH) plugin (`dsh-plugin` branch) are documented here.

## [0.1.12] - 2026-12-11 (AIMatterLab-dsh)

- 修复经 Windows／堡垒机 SSH 中继上传目录时的长帧截断，并在完整性校验通过后再解包。
- 修复检查 SSH 状态时误把待转交终端标为断开、导致「确认登录（转交连接）」消失的问题。
- 作业上传失败时明确提示未调用调度提交；调度回执未知的节点不能重试。修复 `~/` 作业目录解析和 Slurm 上游提交失败后的依赖串联。
- 底部「AIMatterLab」改为会话模式开关，并用颜色和动效显示当前会话的计算流程及作业状态。

## [0.1.11] - 2026-12-11 (AIMatterLab-dsh)

- **Workflow Visualization & Concrete-Form Sync (`流程`)**: Interactive DAG canvas with graph collapse to horizontal parameter grid overview, Tier 1/Tier 2 parameter panels, SHA-256 guarded concrete file editing with bidirectional disk sync, and node/param/graph annotations sent back to the session agent.
- **Global Job Panel & Thorough Background Deletion (`作业`)**: Cross-session 3-tier job queue (`未查看完成/异常 → 进行中 → 已查看/已处理`), local / SSH direct / Slurm (`--dependency=afterok`) / LSF (`-w done`) execution, log tail + SVG curve preview, confirmation modal warning before deleting active/unknown jobs, and persistent SQLite-backed background stop commands (`scancel` / `bkill` / process tree + `aimlab:<attemptId>` sweep) that automatically finish on SSH reconnect.
- **Multi-SSH Multiplexing & Bastion Handoff (`连接`)**: OpenSSH `ControlMaster` (POSIX/WSL2) and pure-Windows/bastion `win_relay` with embedded `xterm.js` tabs, one-time manual 2FA login reuse, explicit 「确认登录（转交连接）」 bastion-menu handoff, coalesced keepalive pings, non-blocking PTY/relay queues, and SFTP / streaming binary file transfer.
- **First-Login Cluster & Tool Discovery + Bundled Skills**: Post-login scheduler/queue/GPU/tool probing (`aimlab_ssh(probe/save_skill)`), 7 bundled skills (`aimlab-core`, `aimlab-onboarding`, `gpumd`, `pygas`, `pydyn`, `mlip-training`, `hpc-schedulers`), and sidebar Control Center settings (UI/terminal font size sliders, default flow layout, log tail line count).
