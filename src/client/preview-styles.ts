export const PREVIEW_CSS = `
.aml-catalog-filters {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.aml-catalog-filters .aml-input { min-width: 0; max-width: 100%; width: auto; }
.aml-catalog-filters input { flex: 1 1 250px; }
.aml-catalog-filters select { flex: 0 1 160px; }
.aml-catalog-filters [role="status"] { white-space: nowrap; }
.aml-center-grid.aml-catalog-grid { grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); }
.aml-font-preview {
  margin-top: auto;
  padding: 10px 12px;
  background: #11161d;
  color: #e6edf3;
  border-radius: 8px;
}
.aml-font-preview-label { display: block; margin-bottom: 4px; color: #adbed5; font-size: var(--aml-small); }
.aml-font-preview samp { white-space: pre-wrap; font: var(--aml-mono-font-size)/1.45 var(--aml-font-mono); }
.aml-chart-inspect {
  position: relative;
  cursor: crosshair;
  margin-block: 10px;
  border-radius: 4px;
}
.aml-chart-inspect:focus-visible { outline: 2px solid var(--aml-accent); outline-offset: 3px; }
.aml-chart-inspect .aml-chart-svg { margin: 0; }
.aml-chart-cursor {
  position: absolute;
  inset-block: 0;
  border-left: 1px dashed var(--aml-accent);
  pointer-events: none;
}
.aml-chart-cursor::after {
  content: '';
  position: absolute;
  top: var(--chart-y);
  translate: -55% -50%;
  width: 10px;
  height: 10px;
  border: 2px solid var(--aml-card);
  background: var(--aml-accent);
  border-radius: 50%;
  box-shadow: 0 0 0 1px var(--aml-accent);
}
.aml-chart-reading {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  align-items: baseline;
  padding: 8px 10px;
  margin-bottom: 6px;
  border-radius: 7px;
  color: var(--aml-muted);
  background: var(--aml-tint);
  font-size: var(--aml-small);
}
.aml-chart-reading span { min-width: 0; overflow-wrap: anywhere; }
.aml-chart-reading b { color: var(--aml-text); font: 600 var(--aml-font-size)/1.5 var(--aml-font-mono); }
.aml-chart-reading span:first-child { color: var(--aml-accent); margin-inline-end: auto; }
.aml-chart-interval {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 2px 8px;
  color: var(--aml-muted);
  font-size: var(--aml-small);
}
`
