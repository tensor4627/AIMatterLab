// Scope changes to the standalone client. Native theme switching also updates these tokens.
export const BRAND_CSS = `
body:not([data-ds-dark-theme]) {
  --aml-accent: #6743a0;
  --aml-muted: #625b72;
  --aml-matter: #7654af;
}
body[data-ds-dark-theme] {
  --aml-accent: #c9b0ff;
  --aml-muted: #c7bdde;
  --aml-matter: #ccb0ff;
}
body :is([data-slot="sidebar"], [data-conversation-content], [data-slot="sidebar.settings"]) {
  --dsw-alias-state-business-primary: var(--aml-accent);
  --dsw-alias-state-business-tertiary: color-mix(in srgb, var(--aml-accent) 12%, var(--aml-bg));
  --dsw-alias-interactive-bg-hover: color-mix(in srgb, var(--aml-accent) 10%, transparent);
}
[data-slot="sidebar"] > :first-child {
  background: linear-gradient(165deg, color-mix(in srgb, var(--aml-accent) 8%, var(--aml-bg)), var(--aml-bg));
}
.aml-quick-settings {
  display: flex;
  width: 100%;
  align-items: center;
  min-height: 36px;
  gap: 8px;
  background: transparent;
  font: inherit;
  color: var(--aml-text);
  border: 0;
  padding: 6px var(--dsh-sidebar-row-padding, 12px);
  border-radius: var(--dsw-radius-md, 8px);
  cursor: pointer;
}
.aml-quick-settings[data-wide="false"] {
  width: 36px;
  justify-content: center;
  padding: 0;
}
.aml-workflow-icon { color: var(--aml-matter); flex: none; }
body[data-ds-dark-theme] .aml-mode-pill[data-state="off"] {
  --aml-mode-bg: var(--aml-card);
  --aml-mode-fg: var(--aml-text);
  --aml-mode-border: var(--aml-muted);
}
[data-shortcut-modal="settings"] button[aria-current="true"] {
  color: var(--aml-accent);
  background-color: color-mix(in srgb, var(--aml-accent) 12%, var(--aml-bg));
}
.aml-quick-settings:hover { background: var(--dsw-alias-interactive-bg-hover); }
.aml-quick-settings:focus-visible { outline: 2px solid var(--aml-accent); }
.aml-wordmark {
  color: var(--aml-text);
  font: 700 18px/1.2 var(--aml-font-sans);
  letter-spacing: -.035em;
  white-space: nowrap;
}
.aml-wordmark > span { color: var(--aml-matter); }
:root:lang(zh) .aml-brand-en, :root:not(:lang(zh)) .aml-brand-zh { display: none; }
[data-conversation-content][data-content-phase="hero"]:has(.aml-home) {
  background:
    radial-gradient(ellipse 80% 45% at 86% 0%, color-mix(in srgb, var(--aml-accent) 6%, transparent), transparent),
    var(--aml-bg);
}
[data-conversation-content][data-content-phase="hero"]:has(.aml-home) [data-conversation-scroll] {
  justify-content: safe center;
}
[data-composer-seat]:has(.aml-home) [data-composer-card] {
  box-shadow: 0 8px 30px color-mix(in srgb, var(--aml-matter) 12%, transparent), 0 0 0 1px color-mix(in srgb, var(--aml-matter) 23%, transparent);
}
[data-composer-seat]:has(.aml-home) [data-composer-card]:focus-within {
  outline: 2px solid color-mix(in srgb, var(--aml-accent) 58%, transparent);
  outline-offset: 1px;
}
.aml-home {
  margin: 0 var(--dsh-composer-side-clearance, 16px) 14px;
  font: 14px/1.55 var(--aml-font-sans);
  color: var(--aml-text);
  display: flex;
  align-items: center;
  gap: 18px;
  container-type: inline-size;
}
.aml-home-brand { display: flex; align-items: center; gap: 7px; }
.aml-home-intro { flex: 1; min-width: 0; }
.aml-home h1 {
  margin: 14px 0 6px;
  font: 600 clamp(23px, 4.6cqw, 34px)/1.3 var(--aml-font-sans);
  color: inherit;
  letter-spacing: -.03em;
  text-wrap: balance;
}
.aml-home p { margin: 0; color: var(--aml-muted); }
.aml-home-actions { display: flex; gap: 4px 22px; flex-wrap: wrap; margin-top: 11px; }
.aml-home-link {
  padding: 4px 0;
  margin: 0;
  color: var(--aml-accent);
  font: 600 13px/1.45 var(--aml-font-sans);
  border: 0;
  background: transparent;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 4px;
}
.aml-home-link:hover { text-decoration: underline; text-underline-offset: 4px; }
.aml-home-link:focus-visible { outline: 2px solid currentColor; outline-offset: 3px; border-radius: 3px; }
.aml-lattice { width: min(30%, 210px); color: var(--aml-matter); flex: none; }
@container (max-width: 520px) {
  .aml-lattice { display: none; }
}
@media (max-height: 560px) {
  .aml-home { margin-bottom: 2px; }
  .aml-home h1 { margin-top: 0; font-size: 22px; }
  .aml-home-brand, .aml-lattice { display: none; }
  .aml-home-actions { margin-top: 3px; }
}
`
