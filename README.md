# AIMatterLab Full

Windows x64 科学计算桌面应用。在对话中创建流程，核对参数和源文件，连接计算资源并跟踪作业。内置科学计算模块、Node.js 和独立的 DeepSeek Harness（DSH）运行环境，无需安装全局 CLI 或额外导入插件。

[下载正式版](https://github.com/tensor4627/AIMatterLab/releases/latest) · [快速入门](docs/QUICKSTART.md) · [Windows 构建与排障](docs/WINDOWS-BUILD.md) · [应用内更新](docs/DESKTOP-UPDATES.md) · [构建验收](docs/releases/full-0.1.17.md)

## 开始使用

从 [最新 Full 正式版](https://github.com/tensor4627/AIMatterLab/releases/latest) 下载 Windows x64 安装包。标有 `unsigned` 的文件未进行 Windows 代码签名，下载后请核对同名 `.sha256` 文件。免安装版请把 `.7z` 完整解压到新目录，再启动 `AIMatterLab Full.exe`。

**从 0.1.16 升级需要手动安装这一次。** 从 0.1.17 起，安装版可在 **设置 → 通用设置** 或 **帮助 → 检查更新** 获取后续 Full 正式版。应用自动检查，由你选择何时下载及安装。优先差分下载，无法复用旧包时回退到完整安装包。免安装版会引导前往发布页手动更新。

1. 在首页打开 **模型设置**，配置提供商。模型协议、密钥管理、会话和智能体调用沿用原生 DSH 服务。提供商和模型名称按实际服务显示。
2. 选择工作区。Full 0.1.18 起，新会话默认启用 AIMatterLab 科学计算提示词，输入框下的 **AIMatterLab** 按钮已开启。可直接参照[快速入门](docs/QUICKSTART.md)生成示例流程图，核对文件差异后再保存。
3. **设置 → 科学计算** 管理默认计算资源、作业轮询、通知和显示偏好。**科学工作台** 集中提供工具模板、手册、连接和作业入口。
4. 需要远程计算时配置 SSH。Windows 原生登录需要系统的 OpenSSH 客户端。计算软件、远端账户及模型服务按需自行配置。

点击 **AIMatterLab** 可关闭当前会话的科学计算模式。重新打开该会话时会保留选择，其他会话不受影响。Full 0.1.17 及更早版本关闭时未保存关闭标记，升级后这类会话会默认开启，如有需要请再次关闭。独立 DSH 插件仍默认关闭。

默认数据目录为 `%APPDATA%\AIMatterLab Full`。会话与模型配置、智能体数据、科学计算数据和默认工作区分别位于 `harness`、`agents`、`science`、`workspace`。与原有 AIMatterLab 和独立 DSH 分开存储，首次运行不会自动复制旧配置文件、连接或作业。已有作业请继续在原环境跟踪。模型服务仍可读取已配置的环境变量。

全新配置默认关闭向 DeepSeek 官方 API 附加会话日志和插件清单。可在 **通用设置** 中主动开启日志共享。正常对话仍会将推理所需的上下文发给所选模型服务。

## 旧版与插件

`main` 与 `dsh-full` 现以 Full 桌面版为主线。[旧版实现](https://github.com/tensor4627/AIMatterLab/tree/archive/legacy-main)及其[历史下载](https://github.com/tensor4627/AIMatterLab/blob/archive/legacy-main/LEGACY-RELEASES.md)已归档。旧版 0.3.x 和 Full 各自管理数据与更新，请在原环境里继续跟踪已有作业。需要安装到独立 DSH 时，使用 [dsh-plugin](https://github.com/tensor4627/AIMatterLab/tree/dsh-plugin)。

插件发布新正式版后，[同步工作流](docs/PLUGIN-SYNC.md)会检查兼容性，在 Windows 上完成打包与验收，通过后发布 Full 正式版。插件与 Full 的版本号独立递增。

## 从源码构建

使用 Windows x64、Node.js **24.22.3** 和 pnpm **11.25.0**。构建将当前 Node 可执行文件和对应许可一同打包。首次构建需要获取锁文件依赖、Electron 和 NSIS 工具。希望运行全部脚本测试时，将 Git for Windows 的 `usr\bin` 加入当前终端的 PATH，确保能找到 `sh.exe`。

```powershell
pnpm install --frozen-lockfile
pnpm run desktop
```

| 命令 | 用途 |
| --- | --- |
| `pnpm run stage` | 从独立的运行时锁文件安装依赖，编译科学计算模块，在 `.build` 中组装桌面应用 |
| `pnpm run typecheck` 和 `pnpm test` | 检查前后端类型和功能回归。首次测试前先运行 `pnpm run stage` |
| `pnpm run package:dir` | 仅生成可直接运行的 Windows 应用目录 |
| `pnpm run package:win` | 生成安装程序、SHA-256 校验文件、`latest.yml`、`.exe.blockmap` 和应用目录 |
| `pnpm run pack:release` | 执行类型检查、组装、测试、打包、安装包核验、导出同一份 `.7z` 免安装包及成品桌面测试 |
| `node tools/pack-release.mjs --verifyOnly` | 复验已有未签名成品，追加 `--archive` 可重新导出免安装包。界面截图保存在 `.build/evidence/packaged/` |

成品测试先核对安装包内容，再将内嵌应用解压到仓库以外的临时目录，以仅含 Windows 系统路径的 PATH 运行隐藏窗口。测试使用临时数据和本机模拟提供商，不执行安装向导。

默认只生成本地未签名构建。准备好 Windows 签名环境后，在类型检查、组装和单元测试通过的基础上运行 `node tools/pack-release.mjs --signed`。签名构建使用独立输出目录，并校验安装包和主程序的 Authenticode 签名有效、签名证书一致。以上命令均不发布到远端。

## 设计与维护

`dsh-full` 基于 `dsh-plugin` 的 0.1.15 搭建桌面程序，随后合入 0.1.16 的流程状态与动画。应用在构建时对锁定版本的前端副本进行定制。升级 DSH 时需核对界面结构、插槽及接口并重跑成品验收。在 Windows 按 `Alt` 显示应用菜单，通过 **帮助 → 关于 AIMatterLab → 开源许可** 查看第三方授权说明。

[软件规范](SPEC.md) · [架构与开发](docs/DEVELOPMENT.md) · [不变量与回归](docs/INVARIANTS.md) · [施工记录](CONSTRUCTION.md) · [更新记录](CHANGELOG.md)
