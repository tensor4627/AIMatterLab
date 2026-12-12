# 附录 · Windows x64 首次构建与排障

适用于 `dsh-full` 的本地未签名安装包。在 Windows x64 上准备 **Node.js 24.22.3 x64** 和 **pnpm 11.25.0**。打包脚本会复制当前 Node 可执行文件并严格校验版本，插件声明的最低版本不适用于桌面打包。

在仓库根目录的 PowerShell 中运行以下命令。前两条的预期输出分别为 `win32 x64 v24.22.3` 和 `11.25.0`。

```powershell
node -p "process.platform + ' ' + process.arch + ' ' + process.version"
pnpm --version
pnpm install --frozen-lockfile
pnpm run package:win
```

首次构建需要访问配置的 npm registry，以及 GitHub 上 `electron/electron` 和 `electron-userland/electron-builder-binaries` 的发布文件及其下载重定向地址。确保工作目录、临时目录和下载缓存可写。使用锁定的预编译依赖时，默认未签名构建通常无需另装 Windows SDK、Visual Studio、7-Zip、NSIS 或全局 DSH，也无需签名证书和模型密钥。

## 按失败阶段排查

| 现象 | 检查方法 |
| --- | --- |
| 根目录安装成功，打包时又在安装依赖 | `package:win` 会按 `runtime/pnpm-lock.yaml` 单独安装 DSH 0.2.2-rc.1。用 `pnpm run install:runtime` 单独复现。冻结安装失败时，检查对应目录的清单、锁文件和 pnpm 版本是否匹配，保留两个锁文件。 |
| 提示 `nodeLinker: hoisted` 或缺少 `conpty.node` | 保留 `runtime/pnpm-workspace.yaml` 的平铺布局，检查是否有环境配置覆盖它。保留开发依赖与可选依赖，包括 `@lydell/node-pty-win32-x64`。不要使用 `--prod` 或 `--no-optional`。 |
| `Downloading Electron binary...` 后失败 | Electron 44.5.1 在首次解析可执行文件路径时按需下载，安装 npm 包成功并不表示二进制已就绪。用 `node -p "require('electron')"` 单独触发并确认返回 `electron.exe` 路径。检查下载代理、证书信任和缓存写权限。 |
| 7za 或 NSIS 下载、解压失败 | electron-builder 26.15.3 自动获取工具，普通用户的默认缓存为 `%LOCALAPPDATA%\electron-builder\Cache`。检查 `ELECTRON_BUILDER_CACHE` 是否指向可写目录。若设置了 `ELECTRON_BUILDER_7ZIP_PATH`，它应指向可信的可执行文件。可用 `pnpm run package:dir` 跳过安装包制作，单独检查应用目录。 |
| NSIS 报 `Can't open output file` | 确认同版本安装包未被其他进程占用。将需要保留的上次构建移至单独目录，然后再运行打包，避免混用不同批次的安装包、校验文件与 `win-unpacked`。 |

## 核对产物

`package:win` 不会发布或运行安装程序。以 0.1.17 为例，保留同目录的 `win-unpacked`、安装包、`.exe.sha256`、`.exe.blockmap` 和 `latest.yml`，再用以下命令核对安装包和解包目录。校验会读取内嵌压缩包，无需安装应用。

```powershell
$out = 'artifacts/0.1.17/win-x64-unsigned'
node tools/verify-installer.mjs --exe "$out/AIMatterLab-Full-0.1.17-win-x64-unsigned-setup.exe"
```


如需同时生成免安装包，运行 `pnpm run pack:release`。已有安装包时使用 `node tools/pack-release.mjs --verifyOnly --archive`。这两条命令均会将程序解压至临时目录，逐文件比对 SHA-256 后启动隐藏窗口测试。构建时和验收时请预留安装包、解压副本和临时目录所需的磁盘空间。

更新包必须来自同一批构建。`node tools/pack-release.mjs --verifyOnly` 会核对应用内更新配置、清单、安装包摘要和块映射。关于差分下载演练和发布顺序，请参阅 [Windows 更新说明](DESKTOP-UPDATES.md)。
