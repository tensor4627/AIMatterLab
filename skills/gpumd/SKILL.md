---
name: gpumd
description: GPUMD 与 GPU-Sampling 使用手册：原生 MD、增强采样、原生 NEB 与 NEP 势函数训练/评估 (`run.in`, `nep.in`, `model.xyz`)。
---

# GPUMD / GPU-Sampling / NEP 参考手册

## 核心可执行与路线
- `gpumd.md` (`gpumd`): 原生分子动力学与几何弛豫。
- `gpumd.sampling` (`gpu-sampling`): GPU-Sampling 增强采样 MD（可联用 pyGAS 序列化偏置）。
- `gpumd.neb` (`gpu-sampling`): 原生 NEB 过渡态搜索（`neb_set` / `neb_run fire`）。
- `nep.train` / `nep.eval` (`nep`): NEP 机器学习势函数训练与测试。

## `run.in` 关键约定（GPU-Sampling release fork 语法）
- **单位**：`time_step` 单位 **fs**；温度 **K**；`iso` 压强 **GPa**；`tperiod` / `pperiod` 为**时间步倍数**（MTTK 气压耦合 `pperiod >= 200`）。
- **系综**：
  - `ensemble nvt_mttk temp <T0> <T1> tperiod <steps>`
  - `ensemble npt_mttk temp <T0> <T1> iso <P0> <P1> tperiod <tp> pperiod <pp>`
  - `ensemble nve`
- **输出指令（严格参数顺序）**：
  - `dump_xyz <group_method> <group_id> <interval> <filename> [vel forces energy_atom]`（全原子示例：`dump_xyz -1 0 100 traj.xyz`）
  - `dump_thermo <interval>`（输出无表头 `thermo.out`：T, K, U, Pxx..Pxy, cell 9 分量，共 18 列）
  - `dump_restart <interval>`（建议整除 `run <steps>`，下游阶段可验证并复制 `restart.xyz` 为下一节点 `model.xyz`）
- **一级参数建议**：`potential`、`ensemble`、温度/压强、`time_step`、`run` 步数。
- **二级参数建议**：`velocity`、`tperiod`/`pperiod`、`dump_thermo`、`dump_xyz`、`dump_restart`。

## `nep.in` 关键参数
- 一级参数：`type`（元素列表）、`cutoff`（径向/角向截断 Å）、`neuron`、`batch`、`maximum_generation`。
- 二级参数：`n_max`、`l_max`、`basis_size`、`lambda_1`/`lambda_2`/`lambda_e`/`lambda_f`/`lambda_v`、`prediction`。
