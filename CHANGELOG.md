# Changelog

All notable user-visible changes for the AIMatterLab DeepSeek Harness (DSH) plugin (`dsh-plugin` branch) are documented here.

## [0.1.11] - 2026-12-11 (AIMatterLab-dsh)

- **Workflow Visualization & Concrete-Form Sync (`流程`)**: Interactive DAG canvas with graph collapse to horizontal parameter grid overview, Tier 1/Tier 2 parameter panels, SHA-256 guarded concrete file editing with bidirectional disk sync, and node/param/graph annotations sent back to the session agent.
- **Global Job Panel & Thorough Background Deletion (`作业`)**: Cross-session 3-tier job queue (`未查看完成/异常 → 进行中 → 已查看/已处理`), local / SSH direct / Slurm (`--dependency=afterok`) / LSF (`-w done`) execution, log tail + SVG curve preview, confirmation modal warning before deleting active/unknown jobs, and persistent SQLite-backed background stop commands (`scancel` / `bkill` / process tree + `aimlab:<attemptId>` sweep) that automatically finish on SSH reconnect.
- **Multi-SSH Multiplexing & Bastion Handoff (`连接`)**: OpenSSH `ControlMaster` (POSIX/WSL2) and pure-Windows/bastion `win_relay` with embedded `xterm.js` tabs, one-time manual 2FA login reuse, explicit 「确认登录（转交连接）」 bastion-menu handoff, coalesced keepalive pings, non-blocking PTY/relay queues, and SFTP / streaming binary file transfer.
- **First-Login Cluster & Tool Discovery + Bundled Skills**: Post-login scheduler/queue/GPU/tool probing (`aimlab_ssh(probe/save_skill)`), 7 bundled skills (`aimlab-core`, `aimlab-onboarding`, `gpumd`, `pygas`, `pydyn`, `mlip-training`, `hpc-schedulers`), and sidebar Control Center settings (UI/terminal font size sliders, default flow layout, log tail line count).
