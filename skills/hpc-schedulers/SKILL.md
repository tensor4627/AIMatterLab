---
name: hpc-schedulers
description: Slurm 与 LSF 集群作业提交、原生 DAG 依赖串联、状态监视与故障恢复手册。
---

# HPC 调度器参考手册（Slurm / LSF）

## 1. Slurm 规范
- 提交命令：`sbatch`；常用参数：`--partition`、`--account`、`--gres=gpu:<n>`、`--cpus-per-task`、`--time`、`--comment="aimlab:<attemptId>"`。
- QoS 用 `qos` 指定。例如 `aimlab_job(action="submit", kind="workflow", workflowId="wf-1", qos="high", slurmOptions={"constraint":"a100","exclusive":true})`。先沿用目标集群的项目约定。仅在用户要求时设置资源默认值，单次指定的参数覆盖同名默认值。
- `slurmOptions` 使用去掉 `--` 的长选项名，值为单个无空格的字符串或表示开关的 `true`。不要将 `#SBATCH` 写进运行命令。插件负责脚本头、作业标识、依赖、日志和回执。
- **同集群 DAG 依赖接续**：`sbatch --dependency=afterok:<id1>:<id2> job.slurm`。上游失败可导致下游一直排队等待依赖。报告部分失败时区分可继续执行的独立节点和受阻的下游。
- 状态查询：`squeue -h -j <ids> -o "%i|%T|%M|%R"` 与历史补查 `sacct -n -X -j <ids> -o "JobID,State,ExitCode"`。

## 2. LSF 规范
- 提交命令：`bsub`；常用参数：`-q <queue>`、`-n <cpus>`、`-gpu "num=<n>"`、`-W <walltime>`、`-J "aimlab_<attemptId>"`。
- **同集群 DAG 依赖接续**：`bsub -w "done(<id1>) && done(<id2>)" < job.lsf`。
- 状态查询：`bjobs -noheader -o "jobid stat run_time pend_reason" <ids>`。

## 3. 首次登录探测与集群 Skill 沉淀
- 初次连接会先探测调度器和队列。`aimlab_ssh(action="probe", resourceId=…, scope="basic")` 可刷新基础结果。完整探测可追加 `executables=["my-tool"]`。检查 `warnings`，超时或未加载环境均不足以证明工具不存在。
- 结合项目约定选择分区、计费账户和模块加载方式。按用户要求通过 `aimlab_ssh(action="save_skill", kind="cluster", resourceId=…, content=…)` 保存配置。可用 `defaultPartition`、`defaultQueue`、`account`、`qos` 与 `slurmOptions` 设置资源默认值。

## 4. 断线与 `unknown` 保护铁律
- 提交前先持久化唯一 `attemptId`；若提交时断网未获得作业号，状态置 `unknown`。
- **严禁自动重新提交 `unknown` 作业**，必须先按 `aimlab:<attemptId>` 标识查询调度器与工作目录 `.aimlab-exit.json`。
- 禁止把本机 Windows 用户名推断为远程 SSH 用户名。
