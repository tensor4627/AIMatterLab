---
name: pydyn
description: PyDyn 分子动力学 (`pydyn.md`) 与增强采样 (`pydyn.sampling`) 执行与单位规范手册。
---

# PyDyn 使用手册

## 核心路线
- `pydyn.md`: 基于 `pydyn.dynamics` 的标准 MD 模拟。
- `pydyn.sampling`: 采样增强版本（与普通核心 PyDyn 环境分开登记，不可假定同一环境同时具备两者）。

## 关键接口规范
- **时间步长单位**：`Simulation.dt` 单位为 **ps**（皮秒），与 GPUMD 的 fs 不同！如界面或用户输入 fs，必须在写入驱动脚本时显式换算（`dt_ps = dt_fs / 1000`）。
- **系综与位力要求**：运行 NPT 系综前必须确认所选力场提供方支持输出位力（virial）。
- **势模型格式区分**：PyDyn 接入 HotPP 等模型时须匹配 **ASE 原子序数（atomic numbers）** 导出格式，不可混用 LAMMPS 类型索引导出包。
- **一级参数建议**：势模型导出文件、结构文件、系综、温度 (K)、`dt` (ps)、总步数 / 采样间隔。
- **二级参数建议**：控温/控压耦合常数、随机种子、轨迹与日志输出频率。
