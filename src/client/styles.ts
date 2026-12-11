export const AIMLAB_CSS = `
.aml-flow-shell, .aml-jobs-shell, .aml-conn-shell {
  --aml-bg: var(--ds-bg-primary, #ffffff);
  --aml-surface: var(--ds-bg-secondary, #f7f8fa);
  --aml-card: var(--ds-bg-elevated, #ffffff);
  --aml-border: var(--ds-border-primary, rgba(128, 128, 128, 0.22));
  --aml-text: var(--ds-text-primary, #1f2328);
  --aml-muted: var(--ds-text-secondary, #656d76);
  --aml-accent: var(--ds-accent-primary, #2563eb);
  --aml-ok: #16a34a;
  --aml-err: #dc2626;
  --aml-warn: #d97706;
  --aml-composer-motion: 180ms;
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  height: 100%;
  color: var(--aml-text);
  background: var(--aml-bg);
  font-size: 13px;
}

@media (prefers-color-scheme: dark) {
  .aml-flow-shell, .aml-jobs-shell, .aml-conn-shell, .aml-center-page {
    --aml-bg: var(--ds-bg-primary, #11151c);
    --aml-surface: var(--ds-bg-secondary, #161b24);
    --aml-card: var(--ds-bg-elevated, #1c222d);
    --aml-border: var(--ds-border-primary, rgba(255, 255, 255, 0.12));
    --aml-text: var(--ds-text-primary, #e6edf3);
    --aml-muted: var(--ds-text-secondary, #8b949e);
  }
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
  min-block-size: 26px;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat]:has([data-aml-composer-disclosure="collapsed"]) :is([data-composer-card], [data-composer-dock], [data-queue-dock], [data-testid="todo-panel"]) {
  visibility: hidden;
  opacity: 0;
  transform: translateY(8px);
  pointer-events: none;
}
[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view]) > [data-composer-seat] :is([data-composer-card], [data-composer-dock]) {
  transition: opacity 180ms ease, transform 180ms ease;
}

:has(> [data-rightbar-col]):has(> :not([data-rightbar-col]) [data-aml-session-view]):not([data-sidebar-drawer]:not([data-sidebar-collapsed])) {
  grid-template-columns: 0px minmax(0px, 1fr) minmax(0px, 0px) !important;
  --dsh-windows-sidebar-width: 0px !important;
}
:has(> [data-rightbar-col]):has(> :not([data-rightbar-col]) [data-aml-session-view]):not([data-sidebar-drawer]:not([data-sidebar-collapsed])) > :is([data-side="sidebar"], [data-side="rightbar"]) {
  visibility: hidden;
  pointer-events: none;
}

.aml-composer-disclosure {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 22px;
  border: 0;
  background: transparent;
  cursor: pointer;
  color: var(--ds-text-secondary, #8b949e);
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
.aml-rail-title { font-weight: 600; font-size: 13px; margin-bottom: 2px; }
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
.aml-job-title { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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

.aml-muted { color: var(--aml-muted); font-size: 11.5px; }
.aml-err-text { color: var(--aml-err); font-size: 11.5px; }
.aml-badge {
  background: var(--aml-accent);
  color: #fff;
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
  font-size: 12px;
  cursor: pointer;
  background: var(--aml-card);
  color: var(--aml-text);
}
.aml-btn-icon { padding: 3px 7px; }
.aml-btn-primary { background: var(--aml-accent); border-color: var(--aml-accent); color: #fff; }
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
  border: 1px solid var(--aml-border);
  border-radius: 6px;
  padding: 5px 8px;
  background: var(--aml-bg);
  color: var(--aml-text);
  font-size: 12.5px;
}
.aml-input-sm { width: auto; padding: 3px 6px; }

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
.aml-param-title { font-weight: 600; font-size: 13px; }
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
.aml-param-label { font-size: 12px; font-weight: 500; }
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
.aml-h2 { margin: 0 0 3px; font-size: 16px; }
.aml-h1 { margin: 0 0 4px; font-size: 18px; }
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
  border-radius: 9px;
  background: var(--aml-card);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.aml-card-head { display: flex; align-items: center; justify-content: space-between; }
.aml-kv { font-size: 12px; color: var(--aml-muted); word-break: break-all; }
.aml-subhead { font-size: 12px; font-weight: 600; margin-top: 4px; }
.aml-log-pre {
  margin: 0;
  max-height: 280px;
  overflow: auto;
  padding: 8px 10px;
  border-radius: 6px;
  background: #0d1117;
  color: #e6edf3;
  font-family: Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
}
.aml-log-pre.is-err { color: #fca5a5; }
.aml-file-list { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto; }
.aml-file-row { display: flex; align-items: center; justify-content: space-between; padding: 3px 0; border-bottom: 1px solid var(--aml-border); }
.aml-mono { font-family: Consolas, monospace; font-size: 12px; }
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
  font-size: 12.5px;
  padding: 10px;
  border: 1px solid var(--aml-border);
  border-radius: 6px;
  background: #0d1117;
  color: #e6edf3;
}
.aml-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.aml-form-grid label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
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
  padding: 20px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--aml-text);
  overflow-y: auto;
  height: 100%;
  box-sizing: border-box;
}
.aml-center-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.aml-seg { display: inline-flex; border: 1px solid var(--aml-border); border-radius: 7px; overflow: hidden; }
.aml-seg button { border: 0; padding: 5px 12px; background: transparent; color: inherit; cursor: pointer; font-size: 12px; }
.aml-seg button.is-active { background: var(--aml-accent); color: #fff; }
.aml-center-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
.aml-sidebar-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 6px 8px;
  font-size: 13px;
}
.aml-bundle-cfg { display: flex; flex-direction: column; gap: 4px; padding: 8px 0; }
`
