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

## 3. 首次登录探测与集群 Skill 沉淀
- 接入新集群时无需预设全局队列：SSH 登录后执行 `aimlab_ssh(action: "probe")`，依据返回的 `sbatch` / `bsub`、可用队列与 GPU 节点信息，向用户确认常用分区/队列、计费账户与模块加载方式。
- 确认完成后调用 `aimlab_ssh(action: "save_skill", kind: "cluster", resourceId, defaultPartition/defaultQueue, content)` 沉淀为该集群的可复用 Skill 并写回 `schedulerDefaults`。

## 4. 断线与 `unknown` 保护铁律
- 提交前先持久化唯一 `attemptId`。若在准备输入或上传阶段失败且未调用调度提交，作业记为明确失败；若调用提交后未取得回执，记为 `unknown`。
- **不重试状态未知的节点**。先用 `aimlab_job(action="control", controlAction="reconcile")` 查询原调度记录及作业目录的 `.aimlab-exit.json`；查询没有找到记录也不等于作业未提交。只重试已明确失败且上游已完成的节点。
- 禁止把本机 Windows 用户名推断为远程 SSH 用户名。
