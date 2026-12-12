# 从插件正式版发布 AIMatterLab Full

[Full 发布工作流](https://github.com/tensor4627/AIMatterLab/actions/workflows/full-release.yml) 由 `main` 维护。`main` 和 `dsh-full` 在每次自动发布时一起快进。插件分支保留自己的版本号和发布物。Full 的独立设置、品牌和终端环境在桌面构建时集成。

## 触发与版本号

- 监听已公开的 `dsh-vX.Y.Z` 正式发布，每小时第 23 分钟再扫描一次，覆盖未收到发布事件的情况。GitHub 调度可能延迟。普通分支提交、仅推送标签、草稿、预发布和 Full 自己的标签均不会直接触发新版发布。
- 默认取最高稳定插件版本。对应提交须属于 `origin/dsh-plugin`，名称和版本必须匹配。已合入的标签跳过，不重复打包。
- Full 取自身补丁号加一与插件版本中的较高者。例如 Full 0.1.17 已含插件 0.1.16，未来合入插件 0.1.17 时，Full 版本会是 0.1.18。
- 手动运行时请在 `main` 选择 **Run workflow**。默认仅预览，提供发布标签可指定版本。取消预览才允许通过验证后正式发布。修改工作流或发布脚本引发的推送只运行验证。

## 验收和发布

1. Linux 在完整历史中核实正式版与分支关系。脚本先在独立 Git 索引中尝试三方合并，保留桌面包配置和 Full 文档。共享代码冲突、插件依赖变化、构建或工作流边界变化会终止自动合并，详见 [合并策略](../tools/sync-plugin.mjs)。
2. Windows 使用只读权限生成带两个父提交的候选版本。运行两份冻结锁文件安装、类型检查、回归测试、打包、安装包内容核对和隔离桌面验收。只向发布任务传递六个文件。当前自动构建为未签名 Windows x64 版。
3. Linux 发布任务重新使用受信任的主线脚本，不安装候选依赖、不运行上传的程序。它重建候选提交，复核提交、标签和六份文件，原子快进 `main`、`dsh-full` 并创建 Full 标签。向草稿逐个上传文件，在全部大小和摘要核对成功后发布正式版，设为 Latest。

## 失败恢复

- 源码冲突时先比较插件与 Full 的共同祖先，在源分支修复问题并发布更高的正式插件版本，或在 Full 中人工集成并重新验收。不要强推已有标签。
- 上传失败且两个分支及标签已经指向候选提交时，在原有工作流运行中只重跑失败的 `publish` 任务，使用原构建产物（保留 14 天）。公开后不可覆盖同名附件。草稿中如有与构建不符的文件或服务器留下的空占位，先人工核对。重新构建可能改变安装包及清单摘要。
- 分支已前进、标签变化或产物已过期时，发布任务会停止。定时扫描会跳过已合入的插件提交。此时应核对远端 Release 和原始成品，再决定如何恢复。

[客户端下载与增量更新](DESKTOP-UPDATES.md) · [Windows 构建](WINDOWS-BUILD.md) · [GitHub 事件说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) · [工作流令牌触发限制](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
