export const TRANSFER_CSS = `
.aml-resource-filters {
  flex: 1 0 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px;
}
.aml-resource-filters .aml-input { min-width: 0; padding: 5px 8px; font-size: var(--aml-small); }
.aml-terminal-context {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 12px;
  padding: 5px 12px;
  font-size: var(--aml-small);
  color: #bdcada;
  background: #192432;
}
.aml-terminal-context strong { color: #fff; }
.aml-terminal-context span:last-child { margin-left: auto; color: #9ebeff; }
.aml-transfer-progress {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 4px 10px;
  color: var(--aml-muted);
  font-size: var(--aml-small);
  font-variant-numeric: tabular-nums;
}
.aml-transfer-progress strong { color: var(--aml-text); }
.aml-transfer-progress progress { width: 100%; accent-color: var(--aml-accent); min-width: 0; }
@media (prefers-reduced-motion: reduce) {
  .aml-transfer-progress progress:indeterminate { visibility: hidden; height: 0; }
}
`
