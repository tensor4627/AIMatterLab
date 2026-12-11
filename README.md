# AIMatterLab (DSH Plugin)

DeepSeek Harness（DSH）的科学计算流程生成、管理、作业监视与可视化审阅插件。

## 核心能力

- **底部「AIMatterLab」**：启用或关闭当前会话的科学计算指导，默认关闭；关闭不影响已提交作业。「流程」「作业」「连接」仍可通过原页签访问。
- **流程（会话页签）**：拓扑有向无环计算流程图（支持收起为小图并切换至横向参数网格总览）、一/二级参数面板、确定形式源文件直编双向同步，以及节点/参数/整图批注回传 Agent 修订。
- **作业（会话页签）**：跨会话全局作业面板，按「未查看完成/异常 → 进行中 → 已查看/已处理」三级排序；支持本地直跑、SSH 直跑、Slurm (`--dependency=afterok`) 与 LSF (`-w done`) 原生依赖链；DAG 节点状态图与单作业日志/轻量 SVG 曲线预览。
- **连接（会话页签）**：基于 OpenSSH `ControlMaster`（Linux/macOS/WSL2）与纯 Windows Relay 降级通道的多连接复用管理，内置 `xterm.js` 多标签终端（一次手动 2FA 登录全程复用）与流式文件传输。
- **侧边栏「AIMatterLab」中心**：工具库与内置科学手册总览、计算资源与调度默认配置。

## 安装方式

在 DSH 侧边栏打开 **插件 → 添加插件**，输入从 GitHub Release **AIMatterLab-dsh** 下载或本地打包生成的 `.tgz` 文件路径（如 `release/aimatterlab-0.1.12.tgz`），安装并启用即可。

或通过 CLI 安装：

```sh
dsh plugin --profile desktop add <插件包绝对路径>/aimatterlab-0.1.12.tgz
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
