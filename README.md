# AIMatterLab (DSH Plugin)

DeepSeek Harness（DSH）的科学计算流程生成、管理、作业监视与可视化审阅插件。

## 核心能力

- **会话模式（对话底栏）** 点击 AIMatterLab 切换当前会话的模式。灰底虚线框表示状态尚未确认，白底表示关闭，蓝底表示启用，绿底表示已有流程。运行中为绿色呼吸灯，未处理的异常为黄色呼吸灯，完成后为蓝底绿框。关闭后不再向 Agent 提供插件指引、手册和工具，已有对话和作业保留。
- **流程（会话页签）** 用四色区分工具、用户输入、中间产物与目标输出。支持搜索节点、筛选异常分支、收起流程图并横向查看参数。可按节点、参数或整图批注，保存前核对参数和源文件差异。
- **作业（会话页签）** 跨会话查看作业和节点状态。未处理的失败与未知回执置顶，其次是未查看的完成作业。部分失败且仍有分支可推进的流程留在活动作业中。
- **连接（会话页签）** 支持纯 Windows OpenSSH 中继与 ControlMaster。首次连接先查调度器和队列，完整探测按需查询软件环境。在连接编辑中可设置每项探测超时、Slurm QoS 和附加参数。
- **侧边栏「AIMatterLab」中心**：工具库与内置科学手册总览、计算资源与调度默认配置。

## 安装方式

从 [AIMatterLab DSH 插件发布页](https://github.com/tensor4627/AIMatterLab/releases/tag/dsh-v0.1.17) 下载 `aimatterlab-0.1.17.tgz`。在 DSH 侧边栏打开 **插件 → 添加插件**，选择该文件，安装并启用。

或通过 CLI 安装：

```sh
dsh plugin --profile desktop add <插件包绝对路径>/aimatterlab-0.1.17.tgz
```

## 文档

- 软件规范：[SPEC.md](SPEC.md)
- 开发与架构文档：[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
- 施工进度：[CONSTRUCTION.md](CONSTRUCTION.md)

## 开发构建

```sh
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
pnpm run pack:release
```
