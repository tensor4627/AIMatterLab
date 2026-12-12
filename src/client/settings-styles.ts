export const SCIENCE_SETTINGS_CSS = `
.aml-science, .aml-science-settings {
  --aml-accent: #6b4ea5;
  --aml-tint: color-mix(in srgb, #8468be 9%, var(--aml-card));
}
body[data-ds-dark-theme] :is(.aml-science, .aml-science-settings) { --aml-accent: #c8b4f3; }
.aml-science .aml-title-group { flex-wrap: wrap; }
.aml-science .aml-title-group h1 {
  margin: 0 0 2px;
  font-size: calc(var(--aml-font-size) + 6px);
  letter-spacing: .02em;
}
.aml-science .aml-seg button.is-active { color: var(--aml-accent); }
.aml-science .aml-catalog-filters input[type="search"] {
  padding-inline: 12px;
  min-height: 38px;
}
.aml-science .aml-catalog-grid .aml-card-head {
  border: 0;
  padding: 0;
  min-height: auto;
}
.aml-science .aml-catalog-grid .aml-tag {
  border-color: transparent;
  color: var(--aml-accent);
  background: var(--aml-tint);
}
.aml-science .aml-catalog-grid .aml-card { gap: 8px; }
.aml-science .aml-catalog-grid p { margin: 0; }
.aml-science-settings {
  color: var(--aml-text);
  font: var(--aml-font-size)/1.55 var(--aml-font-sans);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  min-width: 0;
  width: 100%;
  container-type: inline-size;
  padding-bottom: 4px;
}
.aml-science-settings * { box-sizing: border-box; }
.aml-science-settings :is(input, select, button) {
  font-family: inherit;
  font-variant-numeric: inherit;
  min-width: 0;
  accent-color: var(--aml-accent);
}
.aml-science-settings :is(input, select, button):focus-visible {
  outline: 2px solid var(--aml-accent);
  outline-offset: 2px;
}
.aml-science-settings :disabled { opacity: .62; cursor: wait; }
.aml-science-settings input[aria-invalid="true"] { border-color: var(--aml-err); }
.aml-science-settings :is(h2, h3, p) { margin: 0; }
.aml-science-settings h2 { font-size: calc(var(--aml-font-size) + 4px); }
.aml-science-settings h3 { font-size: calc(var(--aml-font-size) + 1px); }
.aml-pref-heading, .aml-science-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.aml-science-error {
  margin-block: 8px;
  color: var(--aml-err);
  overflow-wrap: anywhere;
  font-size: var(--aml-font-size);
}
.aml-science-settings section { display: grid; gap: 12px; margin-top: 18px; }
.aml-science-settings section + section { border-top: 1px solid var(--aml-border); padding-top: 18px; }
.aml-science-settings input[type="checkbox"] { width: 16px; height: 16px; margin: 0; cursor: pointer; }
.aml-science-settings .aml-font-preview { margin-top: 2px; }
@container (max-width: 380px) {
  .aml-science-settings .aml-form-grid { grid-template-columns: minmax(0,1fr); }
  .aml-science .aml-seg { display: grid; grid-template-columns: 1fr 1fr; width: 100%; }
  .aml-science .aml-seg button:first-child { grid-column: 1 / -1; }
  .aml-science .aml-catalog-filters select { flex-grow: 1; }
}
`
