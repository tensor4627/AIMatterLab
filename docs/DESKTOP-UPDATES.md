# AIMatterLab Full 0.1.17 · Windows 更新

**从 0.1.16 升级时，需要手动下载一次完整安装包。** 0.1.16 尚未内置更新客户端。安装 0.1.17 后，后续版本可在「设置 → 通用设置」检查、下载并确认安装。免安装版用户请下载新的 `.7z`，退出旧应用后解压到新目录。

## 客户端如何选择更新

- 主进程从 `tensor4627/AIMatterLab` 的 GitHub Releases 列表选择版本号更高的正式版。仅接受 `dsh-full-v主版本.次版本.修订号`，例如 `dsh-full-v0.1.17`。忽略草稿、预发布版、其他标签和同版或旧版。
- `resources/app-update.yml` 随应用打包，包含本版的下载目录、`latest` 通道和缓存名。发现新版本后，客户端把通用更新源切换到目标标签的 `releases/download/dsh-full-v<版本>/`，读取该目录的 `latest.yml`。仓库的 **Latest** 现在指向 Full。客户端仍按独立标签筛选，避免混入旧版和独立插件。
- 正常启动时自动检查，之后约每 10 分钟检查一次，失败时延长间隔。检查只读取版本信息。下载可取消，退出应用不会自动安装。确认「安装并重启」前，先保存工作并检查作业。应用将关闭本地服务并断开终端，重启后需核对远程作业状态。

原桌面版 0.3.x 通过 Latest 读取旧格式的签名清单。切换主线后，它可能报告清单校验失败。请使用[历史版本索引](https://github.com/tensor4627/AIMatterLab/blob/archive/legacy-main/LEGACY-RELEASES.md)中的固定下载地址。Full 使用独立数据目录，旧版作业应留在旧环境中管理。

## 安装目录与差分缓存

Windows x64 已打包应用以主程序同目录下的普通文件 `Uninstall AIMatterLab Full.exe` 识别 NSIS 安装版。缺少标记时，客户端只提供手动更新入口，打开对应发布页。免安装包和 `win-unpacked` 均按此处理。不要把新解压目录覆盖到旧安装目录，也不要手工复制卸载程序来启用原位更新。

NSIS 安装时会把完整安装程序复制到 `%LOCALAPPDATA%\aimatterlab-full-updater\installer.exe`。electron-updater 使用同一目录，在 `pending\` 中暂存新包。它优先读取缓存中的 `current.blockmap`，没有时下载旧标签的 `.exe.blockmap`，再利用新版块映射和 HTTP Range 请求重组完整安装包。不要把免安装包或应用主程序当作差分基线。

旧安装包或块映射缺失、服务器不支持分段请求、差分重组失败时，更新器可回退到完整下载安装包。未签名版切换到签名版时文件名变化，也可能需要完整下载。**下载方式回退不会放宽完整性校验，也不会把应用降级。**

## 发布顺序

1. 确认 `package.json`、打包版本和标签一致，按 [Windows 构建说明](WINDOWS-BUILD.md) 准备环境。运行 `pnpm run pack:release` 生成并验收本地未签名候选包。签名发布需准备证书，在类型检查、`pnpm run stage` 和测试通过后运行 `node tools/pack-release.mjs --signed`。打包脚本不会上传文件。
2. 在 `tensor4627/AIMatterLab` 为对应源码创建独立标签的草稿发布。以 0.1.17 为例，使用 `dsh-full-v0.1.17`，发布时设为 **Latest** 正式版，不勾选预发布。
3. 从同一次构建上传下表中的文件。一个标签只发布一套安装包，保留原文件名，最后上传 `latest.yml`。签名版文件名去掉 `-unsigned`，输出目录也随之从 `win-x64-unsigned` 变为 `win-x64`。
4. 确认附件已上传完成，安装包大小和 GitHub 资产的 `sha256:` 摘要与本地一致，`latest.yml` 只指向这一份安装包，再公开正式版。保留旧标签及其安装包和块映射。需要修复时发布更高版本，避免覆盖已有标签的文件或让旧客户端失去差分基线。

| 0.1.17 未签名示例 | 用途 |
| --- | --- |
| `AIMatterLab-Full-0.1.17-win-x64-unsigned-setup.exe` 和同名 `.exe.sha256` | 安装、完整下载与人工核对 |
| `AIMatterLab-Full-0.1.17-win-x64-unsigned-setup.exe.blockmap` | 本次和后续版本差分下载所需，必须上传并保留 |
| `AIMatterLab-Full-0.1.17-win-x64-unsigned.7z` 和同名 `.7z.sha256` | 提供免安装版时一并上传 |
| `latest.yml` | 必传，包含版本、安装包文件名、大小、Base64 编码的 SHA-512 和发布时间 |

客户端比对 GitHub 资产的 SHA-256、更新元数据中的 SHA-512 及文件大小，安装前再次检查。签名构建在 `app-update.yml` 中绑定发布者，签名版拒绝未签名候选包。未签名构建不具备发布者身份证明，发布说明应明确标注。签名发行验收还需确认安装包与应用主程序的 Windows Authenticode 状态均为 `Valid`，签名证书一致。

## 发布前验收

从仓库根目录运行，保留前后两个安装包及对应的 `.exe.blockmap`，在新版安装包旁保留 `latest.yml`。示例使用未签名构建。

```powershell
node --test tests/desktop-updates.test.ts tests/update-artifacts.test.ts tests/update-ui.test.ts
node tools/pack-release.mjs --verifyOnly
$old = 'artifacts/0.1.16/win-x64-unsigned/AIMatterLab-Full-0.1.16-win-x64-unsigned-setup.exe'
$new = 'artifacts/0.1.17/win-x64-unsigned/AIMatterLab-Full-0.1.17-win-x64-unsigned-setup.exe'
node tools/smoke-update.mjs --old $old --new $new
```

`--verifyOnly` 复查现有打包目录、差分块和安装包，启动解压后的应用进行界面验收。签名构建加 `--signed`。

默认验收还通过 `smoke-installed-update.mjs` 在临时副本中模拟安装标记，检查缓存位置、原生更新器、IPC 和下一版本的清单路径，全程离线。要额外检查 GitHub 实际连通性，可运行 `node tools/smoke-installed-update.mjs --dir artifacts/0.1.17/win-x64-unsigned/win-unpacked --live`。它只检查版本与清单。

`smoke-update.mjs` 用临时缓存、回环服务器和 Electron 网络栈模拟发布页、重定向和分段请求。检查 `delta` 使用 Range 且计入两份块映射后仍节省流量，`fallback` 在无基线时完整下载，两者摘要一致，`installerExecuted` 为 `false`。这里仅借用 0.1.16 的文件作为旧基线。

下一版发布前，应在隔离的 Windows 环境中用实际安装的 0.1.17 或更高版本验证后续更新，覆盖取消下载、稍后安装、确认后重启、版本号变化和设置保留。另用新解压的免安装目录确认只能打开发布页。回环测试无法证明真实 GitHub CDN、证书信任链和安装重启流程已通过。
