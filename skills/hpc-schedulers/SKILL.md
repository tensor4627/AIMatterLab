---
name: hpc-schedulers
description: Slurm 与 LSF 集群作业提交、原生 DAG 依赖串联、状态监视与故障恢复手册。
---

# HPC 调度器参考手册（Slurm / LSF）

## 1. Slurm 规范
- 提交命令：`sbatch`；常用参数：`--partition`、`--account`、`--gres=gpu:<n>`、`--cpus-per-task`、`--time`、`--comment="aimlab:<attemptId>"`。
- **同集群 DAG 依赖接续**：`sbatch --dependency=afterok:<id1>:<id2> job.slurm`。上游任一节点失败时下游自动中止为 `DependencyNeverSatisfied`，不会误跑。
- 状态查询：`squeue -h -j <ids> -o "%i|%T|%M|%R"` 与历史补查 `sacct -n -X -j <ids> -o "JobID,State,ExitCode"`。

## 2. LSF 规范
- 提交命令：`bsub`；常用参数：`-q <queue>`、`-n <cpus>`、`-gpu "num=<n>"`、`-W <walltime>`、`-J "aimlab_<attemptId>"`。
- **同集群 DAG 依赖接续**：`bsub -w "done(<id1>) && done(<id2>)" < job.lsf`。
- 状态查询：`bjobs -noheader -o "jobid stat run_time pend_reason" <ids>`。

## 3. 断线与 `unknown` 保护铁律
- 提交前先持久化唯一 `attemptId`；若提交时断网未获得作业号，状态置 `unknown`。
- **严禁自动重新提交 `unknown` 作业**，必须先按 `aimlab:<attemptId>` 标识查询调度器与工作目录 `.aimlab-exit.json`。
- 禁止把本机 Windows 用户名推断为远程 SSH 用户名。
