# AIMatterLab 0.3.8 开发记录

每个 SSH 连接配置以最近确认的总工作区为唯一当前位置。兼容读取已有安装的工作区选择。历史登记用于定位原作业；切换后重新分配执行目录。已确认工作区的服务登记按物理位置匹配，旧版独立服务需要通过迁移流程接入。

- passed：Node 工作区、SSH 服务生命周期、托管 SSH 重新登录三组测试，共 134 项通过。
- not_run：真实集群、科学计算、EXE 打包及安装验证。

HotHam 新草稿使用 `hotham.datasets`、`hotham.train` 和 `hotham.band`。旧的对角化草稿需改用 `hotham.band`，独立评估和哈密顿量重构入口已移除。

- passed：收到停止测试指示前，74 项 Node 测试、3 项 Linux Worker 测试、前端状态机和内置指导源码检查通过。
- not_run：原生交互测试已按要求中止，未取得结果。真实 HotHam 计算未运行。

HotHam 草稿已接入部分目录、数据文件和参数字段。三个入口暂定，其余参数待后续前端更新后再传入。上游交付调整见 [HotHam 交付修改方案](../development/hotham-delivery-handoff.md)。

- not_run：本轮按用户要求未执行测试。上面的通过记录对应此前精简入口的改动。

HotHam 交付关联更新至上游 `c1d9a212c70e0d23539209f5e86873765f22919d`。数据生成和能带通过登记源码中的 `aimlab-tools/tests/run-config.py` 接收 JSON，训练仍由作业生成参数文件。用新版交付运行数据集和能带前，需在目标计算环境登记该版源码。

- passed：核对上游 `master`、三项入口的声明、参数及配置脚本源码。
- passed：0.3.8 源码生产构建、发布元数据、文档链接、前端状态机与内置指导源码回执检查。
- blocked：本机证书存储缺少 AIMatterLab 发布签名私钥，正式签名安装器和更新附件需在发布机生成。
- not_run：本轮未执行 HotHam 科学作业、正式成品提取或包内 `read_scientific_skill` 验收。
