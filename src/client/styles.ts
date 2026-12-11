export const AIMLAB_CSS = `
:root {
  --aml-bg: var(--dsw-alias-bg-layer-1, #ffffff);
  --aml-surface: var(--dsw-alias-bg-layer-2, #f6f8fa);
  --aml-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(15, 23, 42, 0.05));
  --aml-card: var(--dsw-alias-bg-layer-1, #ffffff);
  --aml-border: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.14));
  --aml-border-strong: var(--dsw-alias-border-l4, rgba(15, 23, 42, 0.24));
  --aml-text: var(--dsw-alias-label-primary, #1f2328);
  --aml-muted: var(--dsw-alias-label-secondary, #59636e);
  --aml-accent: var(--dsw-alias-button-info-fill, #4d6bfe);
  --aml-accent-fg: var(--dsw-alias-label-primary-foreground, #ffffff);
  --aml-ok: #16a34a;
  --aml-err: #dc2626;
  --aml-warn: #d97706;
  --aml-font-sans: var(--dsw-font-family-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --aml-font-size: 13px;
  --aml-mono-font-size: 13px;
  --aml-shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.06);
  --aml-composer-motion: 180ms;
}

body[data-ds-dark-theme] {
  --aml-bg: var(--dsw-alias-bg-layer-1, #11151c);
  --aml-surface: var(--dsw-alias-bg-layer-2, #161b24);
  --aml-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.07));
  --aml-card: var(--dsw-alias-bg-layer-1, #181e29);
  --aml-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
  --aml-border-strong: var(--dsw-alias-border-l4, rgba(255, 255, 255, 0.24));
  --aml-text: var(--dsw-alias-label-primary, #e6edf3);
  --aml-muted: var(--dsw-alias-label-secondary, #8b949e);
  --aml-accent: var(--dsw-alias-button-info-fill, #7ea0ff);
  --aml-accent-fg: var(--dsw-alias-label-primary-foreground, #0f1115);
  --aml-shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.28);
}

.aml-center-page *, .aml-flow-shell *, .aml-jobs-shell *, .aml-conn-shell *, .aml-modal *, .aml-bundle-cfg * {
  box-sizing: border-box;
}

:is(.aml-center-page, .aml-flow-shell, .aml-jobs-shell, .aml-conn-shell, .aml-modal) input[type="checkbox"] {
  accent-color: var(--aml-accent);
  cursor: pointer;
}

.aml-flow-shell, .aml-jobs-shell, .aml-conn-shell {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  height: 100%;
  color: var(--aml-text);
  background: var(--aml-bg);
  font-family: var(--aml-font-sans);
  font-size: var(--aml-font-size);
}

[data-aml-session-view] {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
.aml-toast-stack {
  position: absolute;
  top: 10px;
  right: 12px;
  z-index: 600;
  display: flex;
  flex-direction: column;
  gap: 6px;
  pointer-events: none;
}
.aml-toast {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 12px;
  border-radius: 8px;
  background: var(--aml-card);
  border: 1px solid var(--aml-border);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.14);
  font-size: 12px;
}
.aml-toast.is-ok { border-left: 3px solid var(--aml-ok); }
.aml-toast.is-err { border-left: 3px solid var(--aml-err); }

/* Collapse native DSH left sidebar and float bottom composer with hover reveal */
.aml-composer-disclosure {
  display: none;
}

[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) {
  overflow: hidden;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-slot="conversation.session"] > :has(> [data-slot="conversation.view"] [data-aml-session-view]) {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat] {
  position: sticky;
  inset: auto 0 0;
  flex: none;
  margin-top: auto;
  background: transparent;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat]:has([data-aml-composer-disclosure]) {
  min-block-size: 26px;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat] :has(> [data-slot="conversation.input.dock"] [data-aml-composer-disclosure]) {
  position: absolute;
  inset: auto 0 0;
  inline-size: min(100%, calc(var(--dsh-composer-card-max-width, 720px) + 2 * var(--dsh-composer-side-clearance, 16px)));
  margin-inline: auto;
  pointer-events: none;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat] .aml-composer-disclosure {
  display: flex;
  position: absolute;
  z-index: 1;
  inset-block-end: 0;
  inset-inline-start: 50%;
  translate: -50% 0;
  box-sizing: border-box;
  align-items: center;
  justify-content: center;
  inline-size: 40px;
  block-size: 26px;
  padding: 3px 0 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  pointer-events: auto;
  color: var(--aml-muted);
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat] .aml-composer-disclosure[aria-expanded="true"] {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat] :is([data-composer-card], [data-composer-dock], [data-queue-dock], [data-testid="todo-panel"]) {
  pointer-events: auto;
  transition: opacity 180ms ease, transform 180ms ease;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat]:has([data-aml-composer-disclosure="collapsed"]) :is([data-composer-card], [data-composer-dock], [data-queue-dock], [data-testid="todo-panel"]) {
  visibility: hidden;
  opacity: 0;
  transform: translateY(8px);
  pointer-events: none;
}

:has(> [data-rightbar-col]):has(> :not([data-rightbar-col]) [data-aml-session-view]):not([data-sidebar-drawer]:not([data-sidebar-collapsed])) {
  grid-template-columns: 0px minmax(0px, 1fr) minmax(0px, 0px) !important;
  --dsh-windows-sidebar-width: 0px !important;
}
:has(> [data-rightbar-col]):has(> :not([data-rightbar-col]) [data-aml-session-view]):not([data-sidebar-drawer]:not([data-sidebar-collapsed])) > :is([data-side="sidebar"], [data-side="rightbar"]) {
  visibility: hidden;
  pointer-events: none;
}
:has(> [data-rightbar-col]):has(> :not([data-rightbar-col]) [data-aml-session-view]):not([data-sidebar-drawer]:not([data-sidebar-collapsed])) > [data-rightbar-col],
:has(> [data-rightbar-col]):has(> :not([data-rightbar-col]) [data-aml-session-view]):not([data-sidebar-drawer]:not([data-sidebar-collapsed])) > :has([data-sidebar-toggle]):not(:has([data-aml-session-view])) {
  overflow: clip;
  pointer-events: none;
  visibility: hidden;
}

.aml-composer-chevron {
  width: 36px;
  height: 4px;
  border-radius: 999px;
  background: currentColor;
  opacity: 0.45;
  transition: opacity 150ms ease, transform 150ms ease;
}
.aml-composer-disclosure:hover .aml-composer-chevron {
  opacity: 0.9;
  transform: scaleX(1.2);
}

/* Shared rails, cards, inputs, buttons */
.aml-rail {
  width: 220px;
  flex: 0 0 220px;
  border-right: 1px solid var(--aml-border);
  background: var(--aml-surface);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.aml-jobs-rail { width: 268px; flex-basis: 268px; }
.aml-conn-rail {
  width: 295px;
  flex: 0 0 295px;
  border-right: 1px solid var(--aml-border);
  background: var(--aml-surface);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.aml-rail-header {
  padding: 10px 12px;
  border-bottom: 1px solid var(--aml-border);
}
.aml-conn-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.aml-rail-title { font-weight: 600; font-size: var(--aml-font-size); margin-bottom: 2px; }
.aml-rail-list, .aml-conn-list {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.aml-rail-item, .aml-job-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.aml-job-item { flex-direction: column; align-items: stretch; gap: 3px; }
.aml-rail-item:hover, .aml-job-item:hover { background: rgba(127, 127, 127, 0.08); }
.aml-rail-item.is-selected, .aml-job-item.is-selected {
  background: var(--aml-card);
  border-color: var(--aml-accent);
}
.aml-job-item.is-alert { border-left: 3px solid var(--aml-err); }
.aml-job-item.is-unread { border-left: 3px solid var(--aml-ok); }
.aml-job-item-top { display: flex; align-items: center; gap: 6px; }
.aml-job-title { flex: 1; min-width: 0; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aml-job-item-del {
  flex: 0 0 auto;
  border: 0;
  background: transparent;
  color: var(--aml-muted);
  cursor: pointer;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 14px;
  line-height: 1.2;
}
.aml-job-item-del:hover { color: var(--aml-err); background: rgba(220, 38, 38, 0.12); }
.aml-stop-banner {
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid rgba(217, 119, 6, 0.35);
  background: rgba(217, 119, 6, 0.08);
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: calc(var(--aml-font-size) - 0.5px);
}
.aml-job-item-meta { display: flex; justify-content: space-between; font-size: 11px; color: var(--aml-muted); }
.aml-rail-index {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  font-size: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(127, 127, 127, 0.14);
}
.aml-rail-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.aml-muted { color: var(--aml-muted); font-size: calc(var(--aml-font-size) - 1.5px); }
.aml-err-text { color: var(--aml-err); font-size: calc(var(--aml-font-size) - 1.5px); }
.aml-badge {
  background: var(--aml-accent);
  color: var(--aml-accent-fg);
  font-size: 10.5px;
  padding: 0 6px;
  border-radius: 999px;
  font-weight: 600;
}
.aml-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--aml-border);
  color: var(--aml-muted);
}
.aml-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: 0 0 8px;
  background: #9ca3af;
}
.aml-dot-ready, .aml-dot-done { background: var(--aml-ok); }
.aml-dot-active { background: var(--aml-accent); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.2); }
.aml-dot-error, .aml-dot-missing_input { background: var(--aml-err); }
.aml-dot-needs_env, .aml-dot-pending { background: var(--aml-warn); }

.aml-btn, .aml-btn-icon {
  border: 1px solid var(--aml-border);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: calc(var(--aml-font-size) - 1px);
  cursor: pointer;
  background: var(--aml-card);
  color: var(--aml-text);
}
.aml-btn-icon { padding: 3px 7px; }
.aml-btn-primary { background: var(--aml-accent); border-color: var(--aml-accent); color: var(--aml-accent-fg); }
.aml-btn-danger { background: var(--aml-err); border-color: var(--aml-err); color: #fff; }
.aml-btn-ghost:hover { background: rgba(127, 127, 127, 0.1); }
.aml-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.aml-btn-link {
  border: 0;
  background: transparent;
  color: var(--aml-accent);
  font-size: 11.5px;
  cursor: pointer;
  padding: 0 2px;
}

.aml-input, .aml-textarea {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--aml-border-strong);
  border-radius: 7px;
  padding: 7px 10px;
  min-height: 34px;
  background: var(--aml-bg);
  color: var(--aml-text);
  font-size: var(--aml-font-size);
  outline: none;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.aml-input:focus, .aml-textarea:focus {
  border-color: var(--aml-accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--aml-accent) 22%, transparent);
}
.aml-input-sm { width: auto; min-height: 28px; padding: 3px 6px; }

.aml-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  background: rgba(37, 99, 235, 0.1);
  border-bottom: 1px solid var(--aml-border);
  font-size: 12px;
}
.aml-alert-banner {
  margin: 8px 12px 0;
  padding: 8px 12px;
  border-radius: 7px;
  background: rgba(220, 38, 38, 0.12);
  border: 1px solid rgba(220, 38, 38, 0.35);
  color: var(--aml-err);
}

/* Flow view layout & DAG canvas */
.aml-flow-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.aml-flow-split {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
}
.aml-flow-canvas-pane {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.aml-flow-param-pane {
  width: 370px;
  flex: 0 0 370px;
  border-left: 1px solid var(--aml-border);
  overflow-y: auto;
  padding: 10px;
  background: var(--aml-surface);
}
.aml-flow-overview-scroll {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.aml-overview-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.aml-overview-actions { display: flex; gap: 8px; }

.aml-dag-wrap {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.aml-dag-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--aml-border);
  background: var(--aml-surface);
  gap: 8px;
}
.aml-dag-toolbar-left, .aml-dag-toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
}
.aml-zoom-val { font-size: 11.5px; min-width: 38px; text-align: center; color: var(--aml-muted); }
.aml-dag-scroll {
  flex: 1 1 auto;
  overflow: auto;
  background-image: radial-gradient(var(--aml-border) 1px, transparent 1px);
  background-size: 18px 18px;
}
.aml-dag-stage { position: relative; }
.aml-dag-scaled { position: relative; }
.aml-dag-svg { position: absolute; inset: 0; pointer-events: none; color: var(--aml-muted); }
.aml-dag-edge path { stroke: currentColor; stroke-width: 1.8; opacity: 0.55; pointer-events: stroke; }
.aml-dag-edge.is-active { color: var(--aml-accent); }
.aml-dag-edge.is-active path { opacity: 1; stroke-width: 2.3; }
.aml-dag-edge-label { font-size: 10.5px; fill: currentColor; }

.aml-dag-node {
  position: absolute;
  text-align: left;
  border-radius: 10px;
  border: 1.5px solid var(--aml-border);
  background: var(--aml-card);
  color: var(--aml-text);
  padding: 9px 11px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  box-shadow: 0 2px 6px rgba(0,0,0,0.06);
}
.aml-dag-node.is-selected { border-color: var(--aml-accent); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.18); }
.aml-dag-node.aml-tone-done { border-color: rgba(22, 163, 74, 0.55); }
.aml-dag-node.aml-tone-active { border-color: var(--aml-accent); }
.aml-dag-node.aml-tone-error { border-color: var(--aml-err); background: rgba(220, 38, 38, 0.05); }
.aml-port {
  position: absolute;
  top: 50%;
  width: 8px;
  height: 8px;
  margin-top: -4px;
  border-radius: 50%;
  background: var(--aml-card);
  border: 1.5px solid var(--aml-muted);
}
.aml-port-in { left: -5px; }
.aml-port-out { right: -5px; }
.aml-dag-node-top { display: flex; align-items: center; gap: 6px; }
.aml-dag-node-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.aml-dag-node-meta, .aml-dag-node-foot {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--aml-muted);
}

.aml-dag-mini {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--aml-border);
  background: var(--aml-surface);
}
.aml-dag-mini-track {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  flex: 1;
}
.aml-dag-mini-node {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--aml-border);
  background: var(--aml-card);
  color: var(--aml-text);
  cursor: pointer;
  white-space: nowrap;
}
.aml-dag-mini-node.is-selected { border-color: var(--aml-accent); }
.aml-dag-mini-arrow { color: var(--aml-muted); }

/* Parameter Panel: vertical & horizontal grid modes */
.aml-param-card {
  border: 1px solid var(--aml-border);
  border-radius: 9px;
  background: var(--aml-card);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.aml-param-card-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--aml-border);
}
.aml-param-title { font-weight: 600; font-size: var(--aml-font-size); }
.aml-param-header-btns { display: flex; flex-wrap: wrap; gap: 6px; }
.aml-param-stack {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.aml-param-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(215px, 1fr));
  gap: 10px 12px;
}
.aml-param-field { display: flex; flex-direction: column; gap: 4px; }
.aml-param-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.aml-param-label { font-size: calc(var(--aml-font-size) - 1px); font-weight: 500; }
.aml-param-actions { display: inline-flex; align-items: center; gap: 5px; }
.aml-unit { font-size: 11px; color: var(--aml-muted); }
.aml-check-row { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
.aml-tier2-box { border-top: 1px dashed var(--aml-border); padding-top: 8px; display: flex; flex-direction: column; gap: 8px; }
.aml-tier2-toggle {
  align-self: flex-start;
  border: 0;
  background: transparent;
  color: var(--aml-accent);
  cursor: pointer;
  font-size: 12px;
  padding: 0;
}

/* Jobs View */
.aml-jobs-main {
  flex: 1 1 auto;
  min-width: 0;
  overflow-y: auto;
  padding: 12px 16px 36px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.aml-job-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.aml-h2 { margin: 0 0 3px; font-size: calc(var(--aml-font-size) + 3px); }
.aml-h1 { margin: 0 0 4px; font-size: calc(var(--aml-font-size) + 5px); }
.aml-job-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.aml-job-dag-box {
  height: 260px;
  border: 1px solid var(--aml-border);
  border-radius: 9px;
  overflow: hidden;
  display: flex;
}
.aml-job-detail-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 12px;
}
.aml-card {
  border: 1px solid var(--aml-border);
  border-radius: 10px;
  background: var(--aml-card);
  box-shadow: var(--aml-shadow-sm);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.aml-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--aml-border);
  font-size: calc(var(--aml-font-size) + 1px);
}
.aml-kv { font-size: calc(var(--aml-font-size) - 1px); color: var(--aml-muted); word-break: break-all; }
.aml-subhead { font-size: calc(var(--aml-font-size) - 1px); font-weight: 600; margin-top: 4px; }
.aml-log-pre {
  margin: 0;
  max-height: 280px;
  overflow: auto;
  padding: 8px 10px;
  border-radius: 6px;
  background: #0d1117;
  color: #e6edf3;
  font-family: Consolas, monospace;
  font-size: calc(var(--aml-mono-font-size) - 1px);
  line-height: 1.45;
  white-space: pre-wrap;
}
.aml-log-pre.is-err { color: #fca5a5; }
.aml-file-list { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto; }
.aml-file-row { display: flex; align-items: center; justify-content: space-between; padding: 3px 0; border-bottom: 1px solid var(--aml-border); }
.aml-mono { font-family: Consolas, monospace; font-size: calc(var(--aml-mono-font-size) - 0.5px); }
.aml-chart-card { margin-top: 8px; border-top: 1px solid var(--aml-border); padding-top: 8px; }
.aml-chart-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
.aml-chart-svg { width: 100%; height: 170px; display: block; }

/* Connections & Terminal */
.aml-conn-card {
  border: 1px solid var(--aml-border);
  border-radius: 8px;
  background: var(--aml-card);
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.aml-conn-card-top { display: flex; align-items: center; gap: 6px; }
.aml-conn-btns { display: flex; flex-wrap: wrap; gap: 5px; }
.aml-conn-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.aml-term-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--aml-border);
  background: var(--aml-surface);
  overflow-x: auto;
}
.aml-term-tab {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--aml-border);
  border-radius: 6px;
  background: var(--aml-card);
}
.aml-term-tab.is-active { border-color: var(--aml-accent); }
.aml-term-tab-btn, .aml-term-tab-close {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 4px 8px;
  font-size: 12px;
}
.aml-term-tab-close { padding-left: 2px; opacity: 0.65; }
.aml-term-stage {
  flex: 1 1 auto;
  min-height: 0;
  padding: 6px;
  background: #11161d;
  display: flex;
}
.aml-xterm-host { flex: 1 1 auto; min-width: 0; min-height: 0; }

/* Modals & Control Center */
.aml-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
  padding: 20px;
}
.aml-modal {
  width: min(820px, 95vw);
  max-height: 86vh;
  background: var(--aml-card, #ffffff);
  color: var(--aml-text, #1f2328);
  border: 1px solid var(--aml-border, rgba(128,128,128,0.25));
  border-radius: 10px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.aml-modal-sm { width: min(520px, 94vw); }
.aml-modal-head, .aml-modal-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.aml-modal-btns { display: flex; gap: 8px; }
.aml-code-editor {
  width: 100%;
  height: 400px;
  box-sizing: border-box;
  font-family: Consolas, monospace;
  font-size: var(--aml-mono-font-size);
  padding: 10px;
  border: 1px solid var(--aml-border);
  border-radius: 6px;
  background: #0d1117;
  color: #e6edf3;
}
.aml-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.aml-form-grid label:not(.aml-check-row) {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  font-size: calc(var(--aml-font-size) - 0.5px);
  font-weight: 500;
  color: var(--aml-text);
}
.aml-form-grid label.aml-check-row,
.aml-check-row {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  font-size: var(--aml-font-size);
  font-weight: 400;
  color: var(--aml-text);
  cursor: pointer;
  padding-top: 2px;
}
.aml-range-row {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  min-width: 0;
}
.aml-range-row input[type="range"] {
  width: 100%;
  min-width: 0;
  margin: 2px 0 0;
  accent-color: var(--aml-accent);
  cursor: pointer;
}
.aml-range-val {
  display: block;
  text-align: left;
  font-variant-numeric: tabular-nums;
  color: var(--aml-muted);
  font-size: calc(var(--aml-font-size) - 1px);
  line-height: 1.3;
}
.aml-span-2 { grid-column: span 2; }
.aml-empty-state {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 24px;
  gap: 8px;
}
.aml-center-page {
  width: 100%;
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px clamp(16px, 3vw, 32px);
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--aml-text);
  font-family: var(--aml-font-sans);
  font-size: var(--aml-font-size);
  line-height: 1.5;
  overflow-y: auto;
  height: 100%;
  box-sizing: border-box;
}
.aml-center-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--aml-border);
}
.aml-title-group {
  display: flex;
  align-items: center;
  gap: 10px;
}
.aml-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--aml-surface);
  border: 1px solid var(--aml-border);
  border-radius: 9px;
}
.aml-seg button {
  border: 0;
  border-radius: 6px;
  padding: 6px 12px;
  background: transparent;
  color: var(--aml-muted);
  cursor: pointer;
  font-size: calc(var(--aml-font-size) - 0.5px);
  font-weight: 500;
  transition: background 140ms ease, color 140ms ease;
}
.aml-seg button:hover { color: var(--aml-text); }
.aml-seg button.is-active {
  background: var(--aml-card);
  color: var(--aml-text);
  font-weight: 600;
  box-shadow: 0 0 0 1px var(--aml-border), var(--aml-shadow-sm);
}
.aml-center-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 14px;
  align-items: start;
}
.aml-stat-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 0;
  border-bottom: 1px solid var(--aml-border);
  font-size: var(--aml-font-size);
}
.aml-stat-row:last-of-type { border-bottom: 0; }
.aml-stat-label { color: var(--aml-muted); }
.aml-stat-val {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--aml-text);
}
.aml-hint-box {
  margin-top: 2px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--aml-surface);
  border: 1px solid var(--aml-border);
  color: var(--aml-muted);
  font-size: calc(var(--aml-font-size) - 1px);
  line-height: 1.55;
}
.aml-bundle-cfg { display: flex; flex-direction: column; gap: 6px; padding: 8px 0; color: var(--aml-text); }
.aml-bundle-cfg-head { display: flex; align-items: center; gap: 8px; }
.aml-center-page.is-full-workspace {
  max-width: none;
  padding: 14px 18px 10px;
}
.aml-center-embed {
  flex: 1 1 0;
  min-height: 0;
  border: 1px solid var(--aml-border);
  border-radius: 10px;
  overflow: hidden;
  display: flex;
}
.aml-composer-pill {
  --aml-pill-bg: var(--dsw-alias-bg-layer-1, var(--aml-card));
  --aml-pill-border: var(--dsw-alias-border-l3, var(--aml-border));
  --aml-pill-fg: var(--dsw-alias-label-primary, var(--aml-text));
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  block-size: 26px;
  padding-inline: 9px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--aml-pill-border);
  background: var(--aml-pill-bg);
  color: var(--aml-pill-fg);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}
.aml-composer-pill:not([aria-disabled="true"]):hover {
  background: color-mix(in srgb, var(--aml-pill-bg) 94%, var(--aml-pill-fg));
}
.aml-composer-pill:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, var(--aml-accent)));
  outline-offset: 2px;
}
.aml-composer-pill[aria-busy="true"] { cursor: progress; }
.aml-composer-pill[aria-pressed="true"] {
  --aml-pill-bg: color-mix(in srgb, var(--dsw-alias-button-info-fill, var(--aml-accent)) 28%, var(--aml-card));
  --aml-pill-border: var(--dsw-alias-button-info-fill, var(--aml-accent));
  --aml-pill-fg: var(--aml-text);
}
.aml-composer-pill[aria-pressed="true"]:is([data-workflow-status="ready"], [data-workflow-status="cancelled"], [data-workflow-status="running"]) {
  --aml-pill-bg: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--aml-ok)) 38%, var(--aml-card));
  --aml-pill-border: var(--dsw-alias-state-success-primary, var(--aml-ok));
}
.aml-composer-pill[aria-pressed="true"]:is([data-workflow-status="pending"], [data-workflow-status="submitting"], [data-workflow-status="queued"]) {
  --aml-pill-bg: var(--dsw-alias-state-success-tertiary, var(--aml-card));
  --aml-pill-border: var(--dsw-alias-state-success-primary, var(--aml-ok));
  --aml-pill-fg: var(--aml-text);
  border-style: dashed;
}
.aml-composer-pill[aria-pressed="true"]:is([data-workflow-status="failed"], [data-workflow-status="unknown"]) {
  --aml-pill-bg: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--aml-warn)) 40%, var(--aml-card));
  --aml-pill-border: var(--dsw-alias-state-warn-primary, var(--aml-warn));
}
.aml-composer-pill[aria-pressed="true"]:is([data-workflow-status="handled-failed"], [data-workflow-status="handled-unknown"]) {
  --aml-pill-bg: var(--dsw-alias-state-warn-tertiary, var(--aml-card));
  --aml-pill-border: var(--dsw-alias-state-warn-primary, var(--aml-warn));
  --aml-pill-fg: var(--aml-text);
}
.aml-composer-pill[aria-pressed="true"][data-workflow-status="completed"] {
  --aml-pill-border: var(--dsw-alias-state-success-secondary, var(--aml-ok));
  box-shadow: 0 0 0 1px var(--aml-pill-border);
}
.aml-composer-pill[aria-pressed="true"]:is([data-workflow-status="running"], [data-workflow-status="failed"], [data-workflow-status="unknown"])::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  corner-shape: round;
  pointer-events: none;
  box-shadow: 0 0 0 3px var(--aml-pill-border);
  opacity: 0.32;
}
.aml-composer-pill[aria-pressed="true"][data-workflow-fresh="true"]::after {
  animation: aml-pill-breathe 2.2s ease-in-out infinite;
}
@keyframes aml-pill-breathe {
  0%, 100% { opacity: 0.12; }
  50% { opacity: 0.52; }
}
.aml-pill-marker { inline-size: 12px; block-size: 12px; flex: none; }
.aml-pill-status {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
@media (prefers-reduced-motion: reduce) {
  .aml-composer-pill { transition: none; }
  .aml-composer-pill::after { animation: none !important; opacity: 0.32; }
}
@media (forced-colors: active) {
  .aml-composer-pill[aria-pressed="true"] { border-color: Highlight; }
}
`
