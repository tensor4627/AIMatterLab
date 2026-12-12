# AIMatterLab Full 施工记录

在 `dsh-full` 从 `73fe14e2`（插件 0.1.15）开始开发，完成桌面集成后合入 `31a40639`（插件 0.1.16）。工作分成四条并行线，交叉验收时独立复核。

| 分工 | 交付 | 检查方式 |
| --- | --- | --- |
| 主线集成与验收 | 独立依赖、Node、品牌资源、Windows 打包、动画合并 | 核对锁文件、成品启动及模型到流程文件的读写 |
| 桌面运行 | 窗口、原生服务、独立数据目录、退出和重试 | 模拟不可写工作区、恢复、二次启动与监听器退出 |
| 产品前端 | 首页、导航、品牌、统一设置与科学工作台 | 检查模型配置、科学设置持久化和窄窗口表单 |
| 回归与发行检查 | SSH 脚本、模拟提供商、安装包内容、快速入门 | 检查测试回执、内嵌文件目录和关键文件摘要 |

构建与验收入口见 [README](README.md)。以下为原插件分支的历史记录。

# AIMatterLab DSH Plugin 施工清单 (CONSTRUCTION)

> 分支：`dsh-plugin`（孤儿纯净重构分支）
> 架构定位：DeepSeek Harness (DSH) 科学计算流程生成、管理、作业监视与可视化审阅插件（对标 CodeRuler）

## 里程碑进度

- [x] **M0: 纯净分支 `dsh-plugin`、最简 `SPEC.md` 与构建工具链**
  - [x] 建立孤儿工作树分支 `dsh-plugin`（不扰动主工作树未提交改动）
  - [x] 起草最简规范 `SPEC.md` 与本施工文件 `CONSTRUCTION.md`
  - [x] 配置 `package.json`、`cordis.patch.yml`、`tsconfig*.json`
  - [x] 实现客户端单文件打包脚本 `tools/build-client.mjs`（内联 `@xterm/xterm`、`@xterm/addon-fit` 与样式）及发布脚本 `tools/pack-release.mjs`
  - [x] 安装开发依赖并验证空壳构建

- [x] **M1: 共享类型、3 表 SQLite 存储、确定形式双向同步与科学技能库**
  - [x] `src/shared/types.ts`：定义资源、工具模板、一/二级参数、确定形式绑定、DAG 节点/边/批注、作业与三态排序类型
  - [x] `src/storage/db.ts`：基于 `node:sqlite` 的 3 张扁平表（`resources`、`workflows`、`jobs`）+ `settings.json`/`tools.json` + 严格三级作业排序器
  - [x] `src/workflows/concrete-sync.ts` & `src/workflows/service.ts`：DAG 环检测与拓扑排序、确定形式文件生成、JSON Path 与行正则双向同步、SHA-256 冲突保护、批注管理
  - [x] `skills/` & `src/host/skill-provider.ts`：内置 6 大科学引擎与调度器精简使用手册（GPUMD / pyGAS / PyDyn / HotPP·HotHam·TorchNEP / Slurm·LSF）

- [x] **M2: 多 SSH 连接引擎（OpenSSH ControlMaster + 纯 Windows 降级 Relay）与内置 PTY 终端**
  - [x] `src/ssh/win-relay.ts`：精简纯 Windows `ssh.exe` 单连接复用协议（支持 1 次手动 2FA 登录后复用命令与文件传输）
  - [x] `src/ssh/transport.ts`：全平台统一 SSH 管理器（Linux/macOS/Windows-WSL 原生 OpenSSH `ControlMaster`，纯 Windows 自动降级 Relay，tar 管道流式传输与头尾输出裁剪）
  - [x] `src/ssh/terminal.ts`：多标签 PTY 会话池（支持 `node-pty` 与跨平台 Python/Win 降级后端）、16ms 输出微批合帧与 2FA 握手自动探测

- [x] **M3: 作业提交、调度器依赖接续与本地批量 `JobMonitor`**
  - [x] `src/jobs/scripts.ts`：本地/SSH 直跑、Slurm (`--dependency=afterok`)、LSF (`-w "done(...)"`) 批提交脚本、5 行 `.aimlab-exit.json` 自证尾钩、偏置与显式 AOTI 门禁
  - [x] `src/jobs/service.ts`：防重提 `attemptId` / `unknown` 真实状态查明、跨资源接续推进、单连接合并轮询、2FA 断线静默暂停与重连恢复、日志尾部分页与远端 `awk` 抽样曲线

- [x] **M4: DSH Host 入口、3 个高内聚 Agent 工具、HTTP+SSE 接口与 `/aimlab` 命令**
  - [x] `src/host/dsh-types.ts`：DSH Cordis 结构化契约
  - [x] `src/host/tools.ts`：注册 `aimlab_workflow`、`aimlab_job`、`aimlab_ssh` 三个高内聚工具
  - [x] `src/host/http-api.ts`：注册受鉴权保护的 `/aimlab/*` REST + 全局单条 `/aimlab/events` SSE 流
  - [x] `src/host/index.ts`：懒初始化服务、`/aimlab` 斜杠命令、精简 `systemPrompt` 增量摘要与生命周期清理

- [x] **M5: DSH 前端插件（7 个极简模块，完整实现 5 项 UI 交互要求）**
  - [x] `src/client/runtime.ts` & `src/client/api.ts`：响应式 Store + 全局单 SSE 订阅 + 向当前会话发回修订指令
  - [x] `src/client/index.ts`：插件入口、侧边栏条目、3 个会话页签（`流程`/`作业`/`连接`）、左栏自动收起与底边悬停展开对话栏
  - [x] `src/client/dag-canvas.ts`：SVG + HTML 混合交互 DAG 画布（流程编辑态 / 折叠小图态 / 作业状态着色态三合一）
  - [x] `src/client/flow-view.ts`：「流程」页签（左节点栏 + 可折叠主图 + 右侧竖向一/二级参数面板 + 收起后下方横向网格总览 + 确定形式源文件直编器 + 批注回传 Agent）
  - [x] `src/client/jobs-view.ts`：「作业」页签（跨会话三级排序列表 + 未读提醒清除 + DAG/单作业自适应详情 + 日志与轻量 SVG 曲线）
  - [x] `src/client/connections-view.ts`：「连接」页签（多 SSH 状态管理 + 懒加载 `xterm.js` 多标签内置终端 + 文件传输）
  - [x] `src/client/settings-view.ts` & `src/client/styles.ts`：侧边栏设置与工具库管理中心 + 主题自适应样式

- [x] **M6: 自动化测试、全量构建验证与 `.tgz` 发布包验收**
  - [x] `tests/storage-and-jobs-sort.test.ts`
  - [x] `tests/concrete-sync.test.ts`
  - [x] `tests/ssh-and-scripts.test.ts`
  - [x] `tests/host-api-and-tools.test.ts`
  - [x] 运行 `typecheck`、`build`、`test`、`pack:release` 并记录实测结果

## 实测验证回执 (M6 & 边界加固 & 运行时 AGENTS.md)
- 规范与开发文档分离：`SPEC.md` 已剥离全部实现细节，技术设计迁至 `docs/DEVELOPMENT.md`。
- 四处边界实现加固与 5 项缺漏补齐：
  1. 重启自动恢复监控 + 断线 2FA 重连自动查明 `unknown` 真实状态并补齐状态。
  2. 确定形式双向同步跳过注释行 + `FileConflictError` (`409 FILE_CONFLICT`) + 前端「重新加载磁盘最新内容」入口。
  3. 作业面板三级排序精确生命周期：已完成点击即沉底，异常须 `ack_error` 处理后沉底；前端补齐 `job.alert` 悬浮 Toast 通知与 `notifyOnJobDone` 开关。
  4. 新增 `AGENTS.md`（零旧版引用，严格锚定 `SPEC.md`、`docs/DEVELOPMENT.md` 与工具手册，严禁生造词汇）并随包注入 `systemPrompt`。
  5. 补齐 `aimlab_ssh(bind_env)`、`aimlab_workflow(list_tools/save_tool)`、DAG `artifactName` 上下游自动交接、全局 Slurm/LSF 默认分区回退与单连接配置字段；抽离共享 `src/shared/job-sort.ts` 并清理死代码。
- `pnpm run typecheck` (`tsc --noEmit && tsc -p tsconfig.client.json --noEmit`): 退出码 0
- `pnpm run build`: 退出码 0，生成 `dist/host/index.js` 与 `dist/client/client.js`
- `node --test "tests/**/*.test.ts"`: 13/13 全部通过（279ms）
- `pnpm run pack:release`: 退出码 0，产出 `release/aimatterlab-0.1.0.tgz`（152,153 bytes，SHA-256 `2ccc2d9f25034277ee7b2b387d342c105ffd675d0890b2b819b3e526e6aa6318`，已验证内含 `AGENTS.md` 与 `dist/shared/job-sort.js`）
