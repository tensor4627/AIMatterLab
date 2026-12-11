---
name: mlip-training
description: HotPP、HotHam 与 TorchNEP 机器学习势/电子哈密顿量的数据集准备、训练、独立评估与导出手册。
---

# MLIP / 哈密顿量训练与导出手册（HotPP / HotHam / TorchNEP）

## 1. HotPP (`hotpp.train` / `hotpp.eval` / `hotpp.export`)
- **安装名区分**：Python 包名为 `miaonet`，CLI/导入名为 `hotpp`。
- **关键配置层级**：保留 `Data`、`Model`、`Train`、`cutoff` 原字段名：
  - `Data.trainSet` / `Data.testSet`（注意：`testSet` 用于训练期验证与选点，不能替代独立封存测试集）。
  - `Train.targetProp`（如 `["energy", "forces"]`，含 virial 时确认符号转换 `virial = -volume * stress`）与 `Train.weight`。
  - `cutoff`（Å）为顶层必填字段；`Train.maxEpoch` / `Train.maxStep` 须按预算设定（试算用小步数）。
- **导出消费端区分**：`hotpp freeze` 面向 ASE/PyDyn（原子序数语义）与 LAMMPS（类型索引语义）产物**不可互换**；导出与目标环境重载须分开验证。

## 2. HotHam (`hotham.datasets` / `hotham.train` / `hotham.eval` / `hotham.export` / `hotham.diagonalize`)
- 电子哈密顿量建模五阶段，严格区分预测模式（训练 `-1/0`、评估 `1`、导出 `2`）与对角化后处理。

## 3. TorchNEP
- 注意使用注册分支（如 `nep-zbl`）的实际 CLI 与配置格式，不随意切换仓库分支。

## 4. 一/二级参数分层建议
- **一级**：训练集/验证集路径、`cutoff`、`targetProp`、`maxEpoch`/`maxStep`、学习率、导出格式。
- **二级**：`nLayer`、`nEmbedding`、`maxRWay`、`maxOutWay`、`trainBatch`、优化器与权重细项。
