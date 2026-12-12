---
name: pygas
description: pyGAS 集体变量 (CV)、偏置势 (Bias) 构建与验证、WTMetaD 与 OPES 重加权分析手册。
---

# pyGAS CV / Bias / 重加权手册

## 核心路线
- `pygas.build`: 构建并序列化 CV / Bias 计算图（输出 `.pt` / AOTI 产物与 `GAScfg`）。
- 在需要偏置验证的执行节点中设置 `biasValidation.required=true`，并提供 `biasValidation.command`。命令须在实际计算环境中加载目标产物，验证失败时返回非零状态。指定 AOTI 时检查实际加载的后端并禁止回退。核对验证日志后再报告兼容性。
- `bias.validate`: 在**真实目标计算环境**重载序列化偏置，校验原子数 `n_atoms`、物种顺序、周期边界、邻居截断 `neighbor_rc`、`max_neighbors`、力与位力。
- `pygas.reweight` / `pygas.opes-reweight`: WTMetaD 与 OPES 自由能面重加权。

## 关键科学规范
1. **显式 AOTI 门禁**：当用户显式指定 AOTI 导出/后端时，目标环境加载或编译不兼容必须直接失败并保留原始错误，**严禁静默回退**至 TorchScript / Eager。
2. **CoordNum 切片规则**：`CoordNum(n_atoms, switch)` 输出长度为 `n_atoms` 的向量；过滤中心后 `mean` 仍除以 `n_atoms`，取单中心时按对应索引切片。
3. **周期性**：`pdl` 与 `cv_wrap` 按真实定义域设置；配位数通常无周期域。
4. **WTMetaD / OPES 区分**：
   - `WTMetaDGaussianBias` 需显式确认 `sigma`、`weight`、`scale`、`temp`、`bias_factor` 与完整 CV 顺序逐一对齐。
   - `FlexibleWallBias` 用于固定谐波伞窗时上下限设同中心、两侧刚度一致、步进与增长置零。
   - OPES 使用独立过程、核状态文件、续跑与重加权接口。
5. **一级参数建议**：CV 定义/索引、`sigma`、`bias_factor` / `barrier`、`temp`、`pace`、AOTI 开关。
6. **二级参数建议**：`neighbor_rc`、`max_neighbors`、输出/历史容量、重加权温度与直方图网格数。
