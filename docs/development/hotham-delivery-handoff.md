# HotHam 交付修改方案

AIMatterLab 0.3.8 使用 `hotham.datasets`、`hotham.train` 和 `hotham.band` 创建草稿。建议在 HotHam 仓库的 `aimlab-tools/manifest.json`、`SKILL.md` 和 `manual.md` 同步以下输入、参数、产物和执行顺序。每个数据转换案例可以保留自己的示例目录和文档。

| 入口 | 文件端口 | 产物 |
|---|---|---|
| `hotham.datasets` | 一个 DFT 目录，保留各材料与结构的目录层级 | `trainset.pth` |
| `hotham.train` | `trainset.pth`，可选 `testset.pth` 和 `checkpoint.pth` | `model/checkpoint/` 下的模型检查点，训练日志 |
| `hotham.band` | `model.xyz`，以及匹配的 H/S CSR，或者 `model.pth` 和单结构 `inference.pth` | `eigen.npy`、`dos.npy`、`band.png`、`dos.png` |

## 参数与命令

- **数据集。** 主要参数是 `dft`、`hamiltonian_type`、`orbit`、`L_max`。OrthTB 需要邻居截断 `rc`，ABACUS LCAO 需要按实际基组与赝势填写 `orbital_cutoff`、`nonlocal_cutoff`，LCAO 自旋数据需要匹配 `magnetism`、`soc`。次要参数包括数值精度、OrthTB 的 `k_gap` 和有基线矩阵时才适用的 `residual_H`。记录生成器随源码的相对路径，以及每种 DFT 输出必需的目录层级。建议为生成器提供读取独立配置的入口，保留当前示例的运行方式。
- **训练。** 主要参数包括模型类型、`orbit`、`rc`、`L_max`、磁性和 SOC、LCAO 通道或 OrthTB 基底、学习率、轮数和设备。次要参数包括种子、优化器、调度器、精度和检查点间隔。运行时生成配置，设置 `prediction: 0`，用现有分布式入口启动单进程训练。交付参数表排除推理专属字段 `write`、内部字段 `rank` 和当前加载器不支持的 `batch_size`。
- **能带。** 单独声明模型检查点和对应的推理数据，匹配模型类型、轨道、截断、展开阶数、磁性、SOC、通道与精度。检查点路径先以 `prediction: 2` 导出 `h_pred` 和 `olp`，再让随源码的 `diagonal.py` 计算能带和 DOS。已有矩阵可以直接进入第二步。主要参数包括自旋通道、价电子数、k 路径、周期方向和 DOS 网格。次要参数包括路径点数、对称性约化、展宽、能量范围和计算精度。说明自旋 2 的第二个 H 矩阵、参考 H 与残差基线的适用条件。建议让对角化脚本也接收独立配置。

目前 AIMatterLab 使用已登记源码中的示例脚本，通过脚本的 `inputfile` 配置运行。若上游新增稳定的配置 CLI，应同时在交付里写明参数 schema、相对路径、工作目录、命令参数和输出文件名，以便 AIMatterLab 后续改用正式 CLI。
