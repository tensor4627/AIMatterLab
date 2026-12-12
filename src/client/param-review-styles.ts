export const PARAM_REVIEW_CSS = `
.aml-change-review {
  flex: none;
  min-width: 0;
  max-height: min(26vh, 240px);
  overflow: auto;
  border: 1px solid var(--aml-border);
  border-radius: 8px;
  padding: 0 10px;
  background: var(--aml-surface);
  font-size: var(--aml-small);
}
.aml-change-review summary {
  position: sticky;
  top: 0;
  background: var(--aml-surface);
  padding: 7px 0;
  font-weight: 600;
  color: var(--aml-accent);
  cursor: pointer;
}
.aml-review-param { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 6px; margin-bottom: 6px; }
.aml-review-param del { color: var(--aml-muted); }
.aml-review-param ins { color: var(--aml-ok); text-decoration: none; font-weight: 600; }
.aml-review-file { padding-top: 6px; border-top: 1px solid var(--aml-border); margin-bottom: 8px; }
.aml-review-file strong { display: block; margin-bottom: 4px; }
.aml-source-diff { margin-bottom: 8px; }
.aml-diff-row {
  --change: var(--aml-ok);
  display: flex;
  gap: 8px;
  align-items: baseline;
  padding: 3px 6px;
  background: color-mix(in srgb, var(--change) 9%, var(--aml-card));
}
.aml-diff-row[data-change="remove"] { --change: var(--aml-err); }
.aml-diff-row span { min-width: 3.5em; flex: none; color: var(--change); }
.aml-diff-row code { font: inherit; font-family: var(--aml-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.aml-modal:has(.aml-change-review) .aml-code-editor { min-height: 100px; }
`
