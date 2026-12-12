import { PARAM_REVIEW_CSS } from './param-review-styles.ts'
import { PREVIEW_CSS } from './preview-styles.ts'
import { TRANSFER_CSS } from './transfer-styles.ts'

// Slot wrappers use display: contents. Animate each visible card, never the disclosure itself.
const pluginScroll = '[data-conversation-scroll]:has(> [data-slot="conversation.session"] [data-aml-session-view], > [data-slot-factory-children="conversation.content:views"] > [data-slot="conversation.session"] [data-aml-session-view])'
const composerSeat = pluginScroll + ' > [data-composer-seat]'
const composerParts = ':is([data-composer-card], [data-composer-dock], [data-queue-dock], [data-testid="todo-panel"], [data-goal-bar])'

export const AIMLAB_CSS = `
:root {
  --aml-font-size: 13px;
  --aml-mono-font-size: 13px;
}

/* DSH publishes both palette and user font overrides on body. */
body {
  --aml-bg: var(--dsw-alias-bg-layer-1, #fff);
  --aml-surface: color-mix(in srgb, var(--aml-bg) 96%, #48628a);
  --aml-surface-hover: color-mix(in srgb, var(--aml-text) 5%, var(--aml-bg));
  --aml-card: var(--aml-bg);
  --aml-border: var(--dsw-alias-border-l2, #dce2ea);
  --aml-border-strong: color-mix(in srgb, var(--aml-text) 22%, var(--aml-bg));
  --aml-text: var(--dsw-alias-label-primary, #182439);
  --aml-muted: #55657b;
  --aml-accent: #3054c7;
  --aml-accent-fg: #fff;
  --aml-ok: #087353;
  --aml-err: #ba303e;
  --aml-warn: #97520a;
  --aml-tint: color-mix(in srgb, var(--aml-accent) 9%, var(--aml-card));
  --aml-focus: color-mix(in srgb, var(--aml-accent) 18%, transparent);
  --aml-dot-grid: color-mix(in srgb, var(--aml-muted) 19%, transparent);
  --aml-font-sans: var(--dsw-font-family, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif);
  --aml-font-mono: var(--ds-font-family-code, "Cascadia Mono", Consolas, "Microsoft YaHei", monospace);
  --aml-small: max(11px, calc(var(--aml-font-size) - 1px));
  --aml-shadow-sm: 0 1px 3px #1b36500a, 0 3px 9px #1b365005;
  --aml-composer-motion: 160ms;
  --aml-motion: 130ms var(--ds-ease-in-out, ease-out);
}
body[data-ds-dark-theme] {
  --aml-bg: var(--dsw-alias-bg-layer-1, #141922);
  --aml-card: var(--dsw-alias-bg-layer-2, #202734);
  --aml-surface: color-mix(in srgb, var(--aml-bg) 90%, #6477a1);
  --aml-border: #ffffff24;
  --aml-text: var(--dsw-alias-label-primary, #e7edf7);
  --aml-muted: #afbdd0;
  --aml-accent: #9eb6ff;
  --aml-accent-fg: #0f1c3d;
  --aml-ok: #67d8ad;
  --aml-err: #ff9da6;
  --aml-warn: #ffcb80;
  --aml-tint: color-mix(in srgb, var(--aml-accent) 14%, var(--aml-card));
  --aml-shadow-sm: 0 1px 4px #0002;
}
:is([data-aml-session-view], .aml-center-page, .aml-bundle-cfg, .aml-modal) {
  color: var(--aml-text);
  font: var(--aml-font-size)/1.55 var(--aml-font-sans);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
:is([data-aml-session-view], .aml-center-page, .aml-modal) :is(button, input, textarea, select) {
  font-family: inherit;
  font-variant-numeric: inherit;
}
:is([data-aml-session-view], .aml-center-page, .aml-modal) :is(button, [role="button"], summary, input, select, textarea):focus-visible,
.aml-composer-disclosure:focus-visible {
  outline: 2px solid var(--aml-accent);
  outline-offset: 2px;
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
  top: 12px;
  right: 14px;
  max-width: min(420px, calc(100% - 28px));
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
  font-size: var(--aml-small);
}
.aml-toast.is-partial { border-left: 3px solid var(--aml-warn); }
.aml-toast.is-ok { border-left: 3px solid var(--aml-ok); }
.aml-toast.is-err { border-left: 3px solid var(--aml-err); }

/* Collapse native DSH left sidebar and float bottom composer with hover reveal */
.aml-composer-disclosure {
  display: none;
}

${pluginScroll} {
  overflow: hidden;
}
${pluginScroll} [data-slot="conversation.session"] > :has(> [data-slot="conversation.view"] [data-aml-session-view]) {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
}
${composerSeat} {
  position: sticky;
  inset: auto 0 0;
  flex: none;
  margin-top: auto;
  background: transparent;
}
${composerSeat}:has([data-aml-composer-disclosure]) {
  min-block-size: 26px;
}
${composerSeat} :has(> [data-slot="conversation.input.dock"] [data-aml-composer-disclosure]) {
  position: absolute;
  inset: auto 0 0;
  inline-size: min(100%, calc(var(--dsh-composer-card-max-width, 720px) + 2 * var(--dsh-composer-side-clearance, 16px)));
  margin-inline: auto;
  pointer-events: none;
}
${composerSeat} .aml-composer-disclosure {
  display: flex;
  position: absolute;
  z-index: 1;
  inset-block-end: 0;
  inset-inline-start: 50%;
  translate: -50% 0;
  box-sizing: border-box;
  align-items: center;
  justify-content: center;
  inline-size: 72px;
  block-size: 26px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  pointer-events: auto;
  color: var(--aml-muted);
}
${composerSeat} .aml-composer-disclosure[data-pinned] {
  inset-block-end: 100%;
  background: var(--aml-card);
  border: 1px solid var(--aml-border);
  border-radius: 999px;
}
${composerSeat} .aml-composer-disclosure[aria-expanded="true"]:not([data-pinned]) {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}
${composerSeat} ${composerParts} {
  pointer-events: auto;
  transition: opacity var(--aml-composer-motion) ease, transform var(--aml-composer-motion) ease, visibility 0s;
}
${composerSeat}:has([data-aml-composer-disclosure="collapsed"]) ${composerParts} {
  visibility: hidden;
  opacity: 0;
  transform: translateY(12px);
  transition-delay: 0s, 0s, var(--aml-composer-motion);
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
  width: 42px;
  height: 4px;
  border-radius: 999px;
  background: currentColor;
  opacity: 0.62;
  transition: opacity 150ms ease, transform 150ms ease;
}
.aml-composer-disclosure:hover .aml-composer-chevron {
  opacity: 1;
  color: var(--aml-accent);
  transform: scaleX(1.2);
}

/* Shared rails, cards, inputs, buttons */
.aml-rail, .aml-conn-rail {
  flex: 0 0 clamp(174px, 17%, 240px);
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--aml-border);
  background: var(--aml-surface);
}
.aml-jobs-rail { flex-basis: clamp(232px, 22%, 306px); }
.aml-conn-rail { flex-basis: clamp(306px, 28%, 366px); }
.aml-rail-header {
  padding: 16px;
  border-bottom: 1px solid var(--aml-border);
}
.aml-conn-rail-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.aml-rail-title { font-weight: 650; font-size: calc(var(--aml-font-size) + 2px); margin-bottom: 3px; }
.aml-rail-list, .aml-conn-list {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.aml-rail-item, .aml-job-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  text-align: left;
  flex-shrink: 0;
  min-width: 0;
  padding: 9px 10px;
  border-radius: 9px;
  font-size: var(--aml-font-size);
  line-height: 1.5;
  transition: background-color var(--aml-motion), border-color var(--aml-motion);
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.aml-job-item { flex-direction: column; align-items: stretch; gap: 5px; }
.aml-rail-item:hover, .aml-job-item:hover { background: var(--aml-surface-hover); }
.aml-rail-item.is-selected, .aml-job-item.is-selected {
  background: var(--aml-tint);
  border-color: color-mix(in srgb, var(--aml-accent) 35%, transparent);
  color: var(--aml-accent);
}
.aml-rail-item.is-selected { font-weight: 600; }
.aml-rail-item .aml-rail-text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  white-space: normal;
}
.aml-job-item-meta > span:first-child { word-break: keep-all; }
.aml-rail-item.is-selected .aml-rail-index { background: var(--aml-accent); color: var(--aml-accent-fg); }
.aml-job-item.is-alert { border-left: 3px solid var(--aml-err); }
.aml-job-item[data-status="partial_failed"].is-alert { border-left-color: var(--aml-warn); }
.aml-job-item[data-status="cancelled"] .aml-dot { background: var(--aml-muted); }
.aml-job-item[data-status="partial_failed"] .aml-dot { background: var(--aml-warn); }
.aml-job-item[data-status="partial_failed"] .aml-job-item-meta > :first-child,
.aml-partial-summary { color: var(--aml-warn); font-weight: 600; }
.aml-job-item.is-unread { border-left: 3px solid var(--aml-ok); }
.aml-job-item-top { display: flex; align-items: center; gap: 6px; }
.aml-job-title { flex: 1; min-width: 0; font-size: var(--aml-font-size); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
  font-size: var(--aml-font-size);
}
.aml-job-item-meta { text-wrap: pretty; display: flex; flex-wrap: wrap; gap: 2px 8px; justify-content: space-between; font-size: var(--aml-small); color: var(--aml-muted); }
.aml-rail-index {
  flex: none;
  min-width: 22px;
  height: 22px;
  border-radius: 50%;
  font-size: var(--aml-small);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--aml-card);
  color: var(--aml-muted);
  border: 1px solid var(--aml-border);
}
.aml-rail-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.aml-muted { color: var(--aml-muted); font-size: var(--aml-small); }
.aml-err-text { color: var(--aml-err); font-size: var(--aml-small); }
.aml-badge {
  background: var(--aml-accent);
  color: var(--aml-accent-fg);
  font-size: var(--aml-small);
  padding: 0 6px;
  border-radius: 999px;
  font-weight: 600;
}
.aml-tag {
  font-size: var(--aml-small);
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
.aml-dot-active { background: var(--aml-accent); box-shadow: 0 0 0 3px var(--aml-focus); }
.aml-dot-error, .aml-dot-missing_input { background: var(--aml-err); }
.aml-dot-needs_env, .aml-dot-pending { background: var(--aml-warn); }

.aml-btn, .aml-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--aml-border-strong);
  border-radius: 8px;
  min-height: 30px;
  padding: 5px 10px;
  font-size: var(--aml-small);
  font-weight: 500;
  line-height: 1.45;
  cursor: pointer;
  background: var(--aml-card);
  color: var(--aml-text);
  transition: background-color var(--aml-motion), border-color var(--aml-motion), box-shadow var(--aml-motion);
}
.aml-btn-icon { padding: 3px 7px; min-width: 30px; }
.aml-btn-primary { background: var(--aml-accent); border-color: transparent; color: var(--aml-accent-fg); }
.aml-btn-caution { color: var(--aml-err); }
.aml-btn-danger { background: #b52e39; border-color: transparent; color: white; }
.aml-btn-ghost:hover:not(:disabled), .aml-btn-icon:hover { background: var(--aml-tint); border-color: var(--aml-accent); }
.aml-btn-caution:hover { background: color-mix(in srgb, var(--aml-err) 9%, var(--aml-card)); border-color: var(--aml-err); }
:is(.aml-btn-danger, .aml-btn-primary):hover:not(:disabled) { box-shadow: 0 2px 6px #14254429, inset 0 0 0 32px #0001; }
.aml-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.aml-btn-link:hover, .aml-tier2-toggle:hover { text-decoration: underline; text-underline-offset: 3px; }
.aml-btn-link {
  border: 0;
  background: transparent;
  color: var(--aml-accent);
  font-size: var(--aml-small);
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
  background: var(--aml-tint);
  border-bottom: 1px solid var(--aml-border);
  font-size: var(--aml-small);
}
.aml-alert-banner {
  --tone: var(--aml-err);
  padding: 10px 14px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--tone) 7%, var(--aml-card));
  border: 1px solid color-mix(in srgb, var(--tone) 28%, transparent);
  color: var(--tone);
}
.aml-alert-banner[data-status="partial_failed"] { --tone: var(--aml-warn); }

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
  flex: 0 0 clamp(306px, 34%, 390px);
  min-width: 0;
  border-left: 1px solid var(--aml-border);
  overflow-y: auto;
  padding: 14px;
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
  flex-wrap: wrap;
  gap: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.aml-overview-actions { display: flex; flex-wrap: wrap; gap: 8px; }

.aml-dag-wrap {
  min-width: 0;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.aml-dag-toolbar {
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--aml-border);
  background: var(--aml-card);
  gap: 8px;
}
.aml-dag-toolbar-left, .aml-dag-toolbar-right {
  flex-wrap: wrap;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}
.aml-dag-toolbar-left .aml-muted { margin-right: 6px; }
.aml-zoom-val { font-size: var(--aml-small); min-width: 38px; text-align: center; color: var(--aml-muted); }
.aml-dag-scroll {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  background-color: color-mix(in srgb, var(--aml-surface) 55%, var(--aml-bg));
  background-image: radial-gradient(var(--aml-dot-grid) 0.9px, transparent 1px);
  background-size: 20px 20px;
}
.aml-dag-stage { position: relative; flex: none; margin: auto; overflow: clip; }
.aml-dag-scaled { position: relative; }
.aml-dag-wrap, .aml-dag-mini {
  --aml-water: #b5edd2;
  --aml-failure: #ffd0d1;
  --aml-selection: #2469e8;
  --tool: #6840bb;
  --input-fg: #785100;
  --input-fill: #ffd333;
  --product: #1666b6;
  --target: #087044;
  --aml-node-type: var(--aml-muted);
}
body[data-ds-dark-theme] :is(.aml-dag-wrap, .aml-dag-mini) {
  --aml-water: #174936;
  --aml-failure: #612932;
  --aml-selection: #76afff;
  --tool: #c9adff;
  --input-fg: #ffe091;
  --input-fill: #ffca24;
  --product: #8ec6ff;
  --target: #72e0aa;
}
.aml-dag-wrap [data-kind="tool"] { --aml-node-type: var(--tool); }
.aml-dag-wrap [data-kind="user_input"] { --aml-node-type: var(--input-fg); --aml-kind-fill: var(--input-fill); }
.aml-dag-wrap [data-kind="intermediate"] { --aml-node-type: var(--product); }
.aml-dag-wrap [data-kind="target"] { --aml-node-type: var(--target); }
.aml-dag-options, .aml-dag-legend, .aml-dag-find {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.aml-dag-options {
  padding: 6px 12px;
  background: var(--aml-card);
  border-bottom: 1px solid var(--aml-border);
  justify-content: space-between;
}
.aml-dag-legend { gap: 6px 12px; font-size: clamp(11px, var(--aml-small), 13px); }
.aml-dag-legend span { display: inline-flex; align-items: center; gap: 5px; color: var(--aml-muted); }
.aml-dag-legend span::before {
  content: '';
  width: 9px;
  height: 9px;
  border-radius: 3px;
  background: var(--aml-kind-fill, var(--aml-node-type));
  border: 1px solid color-mix(in srgb, var(--aml-node-type) 30%, transparent);
}
.aml-dag-find .aml-input { width: 120px; }
.aml-dag-find .aml-input::placeholder { color: var(--aml-muted); }
.aml-dag-find .aml-btn[aria-pressed="true"] { background: var(--aml-tint); color: var(--aml-accent); }
.aml-dag-find .aml-btn-icon { padding: 0; min-width: 26px; min-height: 26px; }
.aml-dag-svg { position: absolute; inset: 0; pointer-events: none; }
.aml-dag-edge { color: var(--aml-node-type); }
.aml-wire-hit { stroke: transparent; stroke-width: 12; pointer-events: stroke; }
.aml-wire-line {
  stroke: currentColor;
  stroke-width: 1.7;
  opacity: 0.65;
  transition: opacity var(--aml-motion);
}
.aml-dag-edge.is-active .aml-wire-line { opacity: 1; stroke-width: 2.5; }
.aml-dag-edge-label {
  display: flex;
  align-items: center;
  gap: 3px;
  position: absolute;
  transform: translate(-50%, -50%);
  border: 1px solid color-mix(in srgb, var(--aml-node-type) 28%, var(--aml-card));
  padding: 0 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--aml-node-type) 9%, var(--aml-card));
  font: clamp(11px, var(--aml-small), 13px)/20px var(--aml-font-mono);
  white-space: nowrap;
  cursor: help;
}
.aml-dag-edge-label span, .aml-dag-badge span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.aml-dag-edge-label.is-active { border-color: var(--aml-node-type); }
.aml-dag-node[data-match] { outline: 2px dashed var(--aml-accent); outline-offset: 4px; }
.aml-dag-node .aml-dag-tool, .aml-dag-badge {
  color: var(--aml-node-type);
  background: color-mix(in srgb, var(--aml-kind-fill, var(--aml-node-type)) 12%, var(--aml-card));
  border-radius: 5px;
  padding: 1px 6px;
  font-size: clamp(11px, var(--aml-small), 14px);
  line-height: 1.42;
}
.aml-dag-node .aml-dag-tool { font-weight: 600; }
.aml-dag-badge {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  background: color-mix(in srgb, var(--aml-kind-fill, var(--aml-node-type)) 16%, var(--aml-card));
}
.aml-dag-badge[data-kind="user_input"] { background: color-mix(in srgb, var(--input-fill) 32%, var(--aml-card)); }
.aml-dag-badge b { flex: none; font-weight: 600; }
.aml-dag-badge span { font-family: var(--aml-font-mono); }

.aml-dag-node {
  position: absolute;
  text-align: left;
  border-radius: 10px;
  border: 1px solid var(--aml-border-strong);
  background: var(--aml-card);
  color: var(--aml-text);
  padding: 9px 12px;
  line-height: 1.35;
  transition: box-shadow var(--aml-motion), border-color var(--aml-motion);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  box-shadow: 0 2px 5px #13294c0d;
}
.aml-dag-node, .aml-dag-mini-node {
  isolation: isolate;
  overflow: hidden;
  --aml-muted: #43556a;
  --aml-ok: #075d42;
  --aml-err: #a11c30;
}
body[data-ds-dark-theme] :is(.aml-dag-node, .aml-dag-mini-node) {
  --aml-muted: #c5d2df;
  --aml-ok: #82efbd;
  --aml-err: #ffb2b8;
}
.aml-dag-node:hover, .aml-dag-mini-node:hover { border-color: var(--aml-border-strong); box-shadow: 0 3px 12px #13294c18; }
.aml-dag-node.aml-tone-done { --node-tone: var(--aml-ok); }
.aml-dag-node.aml-tone-active { --node-tone: var(--aml-accent); }
.aml-dag-node.aml-tone-error { --node-tone: var(--aml-err); }
:is(.aml-dag-node, .aml-dag-mini-node):is([data-run-status="failed"], [data-run-status="unknown"]) {
  background: var(--aml-failure);
}
.aml-dag-node[data-run-status] .aml-dag-node-meta span:last-child { color: var(--node-tone, var(--aml-muted)); font-weight: 600; }
.aml-dag-node.is-selected, .aml-dag-mini-node.is-selected {
  border-color: var(--aml-selection);
  box-shadow: 0 0 0 1px var(--aml-selection), 0 2px 8px #13294c12;
}
/* The 14px wave straddles the midline. Half full signifies activity, not measured progress. */
.aml-node-fill {
  position: absolute;
  inset: -14px 0 0;
  overflow: clip;
  z-index: -1;
  pointer-events: none;
  color: var(--aml-water);
  transform: translateY(0);
  transition: transform 650ms ease-out;
}
.aml-node-fill::after { content: ""; position: absolute; inset: 13px 0 0; background: currentColor; }
[data-run-status="running"] > .aml-node-fill { transform: translateY(50%); }
.aml-node-wave {
  position: absolute;
  top: 0;
  left: 0;
  width: 200%;
  height: 14px;
  fill: currentColor;
}
@media (prefers-reduced-motion: no-preference) {
  [data-run-status="running"] > .aml-node-fill { animation: aml-pour 850ms ease-out; }
  .aml-node-wave { animation: aml-wave 4s linear infinite; }
}
@keyframes aml-pour {
  from { transform: translateY(101%); }
  74% { transform: translateY(47%); }
  to { transform: translateY(50%); }
}
@keyframes aml-wave { to { transform: translateX(-50%); } }
.aml-dag-node-top { display: flex; min-width: 0; align-items: center; gap: 6px; }
.aml-dag-node-title { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--aml-font-size); }
.aml-dag-node-foot, .aml-dag-node-meta span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aml-dag-node-meta span:last-child { flex-shrink: 0; max-width: 60%; }
.aml-dag-node-meta { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.aml-dag-node-meta, .aml-dag-node-foot {
  max-width: 100%;
  font-size: var(--aml-small);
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
  padding: 3px;
  scroll-padding-inline: 3px;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  min-width: 0;
  flex: 1;
}
.aml-dag-mini-node {
  position: relative;
  flex: none;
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
.aml-dag-mini-status { font-size: var(--aml-small); }
.aml-dag-mini-arrow { color: var(--aml-muted); }

/* Parameter Panel: vertical & horizontal grid modes */
.aml-param-card {
  border: 1px solid var(--aml-border);
  border-radius: 9px;
  background: var(--aml-card);
  padding: 14px 16px;
  box-shadow: var(--aml-shadow-sm);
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
.aml-param-title { font-weight: 650; font-size: calc(var(--aml-font-size) + 2px); }
.aml-param-header-btns { display: flex; flex-wrap: wrap; gap: 6px; }
.aml-param-stack {
  display: flex;
  flex-direction: column;
  gap: 13px;
}
.aml-param-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 215px), 1fr));
  gap: 10px 12px;
}
.aml-param-field { display: flex; flex-direction: column; gap: 4px; }
.aml-param-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.aml-param-label { font-size: var(--aml-font-size); font-weight: 500; }
.aml-param-actions { display: inline-flex; flex-shrink: 0; align-items: center; gap: 5px; }
.aml-unit { font-size: var(--aml-small); color: var(--aml-muted); }
.aml-check-row { display: inline-flex; align-items: center; gap: 6px; font-size: var(--aml-small); }
.aml-tier2-box { border-top: 1px dashed var(--aml-border); padding-top: 8px; display: flex; flex-direction: column; gap: 8px; }
.aml-tier2-toggle {
  align-self: flex-start;
  border: 0;
  background: transparent;
  color: var(--aml-accent);
  cursor: pointer;
  font-size: var(--aml-small);
  padding: 0;
}

/* Jobs View */
.aml-jobs-main {
  flex: 1 1 auto;
  min-width: 0;
  overflow-y: auto;
  padding: 18px 20px 36px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.aml-jobs-main > * { flex-shrink: 0; }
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
  container-type: inline-size;
  height: clamp(330px, 50vh, 450px);
  min-width: 0;
  border: 1px solid var(--aml-border);
  border-radius: 9px;
  overflow: hidden;
  display: flex;
}
@container (min-width: 880px) {
  .aml-dag-job {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
  .aml-dag-job .aml-dag-scroll { grid-column: 1 / -1; }
  .aml-dag-job .aml-dag-toolbar-right { display: none; }
  .aml-dag-job .aml-dag-options { padding-left: 0; }
}
.aml-job-detail-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
  gap: 12px;
}
.aml-card {
  min-width: 0;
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
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--aml-border);
  font-size: calc(var(--aml-font-size) + 1px);
}
.aml-kv { font-size: var(--aml-small); color: var(--aml-muted); word-break: break-all; }
.aml-subhead { font-size: var(--aml-font-size); font-weight: 600; margin-top: 4px; }
.aml-log-pre {
  margin: 0;
  max-height: 280px;
  overflow: auto;
  padding: 8px 10px;
  border-radius: 6px;
  background: #0d1117;
  color: #e6edf3;
  font-family: var(--aml-font-mono);
  font-size: var(--aml-mono-font-size);
  line-height: 1.45;
  white-space: pre-wrap;
}
.aml-log-pre.is-err { color: #fca5a5; }
.aml-file-list { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto; }
.aml-file-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; justify-content: space-between; padding: 3px 0; border-bottom: 1px solid var(--aml-border); }
.aml-mono { font-family: var(--aml-font-mono); font-size: var(--aml-mono-font-size); }
.aml-chart-card { margin-top: 8px; border-top: 1px solid var(--aml-border); padding-top: 8px; }
.aml-chart-head, .aml-chart-range { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; }
.aml-chart-head select { max-width: 100%; }
.aml-chart-svg { width: 100%; height: 150px; display: block; margin: 10px 0; }
.aml-chart-range { color: var(--aml-muted); font-size: var(--aml-small); }

/* Connections & Terminal */
.aml-conn-card {
  box-shadow: var(--aml-shadow-sm);
  flex: none;
  border: 1px solid var(--aml-border);
  border-radius: 8px;
  background: var(--aml-card);
  padding: 13px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.aml-conn-card-top { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.aml-conn-card-top strong { font-size: calc(var(--aml-font-size) + 1px); }
.aml-conn-card .aml-tag { font-size: var(--aml-small); }
.aml-connection-state { margin-left: auto; color: var(--aml-muted); font-size: var(--aml-small); }
.aml-conn-card[data-state="connected"] .aml-connection-state { color: var(--aml-ok); }
.aml-conn-card[data-state="disconnected"] .aml-dot { background: var(--aml-muted); }
.aml-conn-card[data-state="error"] .aml-connection-state { color: var(--aml-err); }
.aml-conn-card details summary { padding-block: 3px; }
.aml-conn-card details summary:hover { color: var(--aml-accent); }
.aml-conn-btns { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 5px; }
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
.aml-term-tabs > * { flex: none; white-space: nowrap; }
.aml-term-tab {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--aml-border);
  border-radius: 6px;
  background: var(--aml-card);
}
.aml-term-tab.is-active { color: var(--aml-accent); border-color: var(--aml-accent); background: var(--aml-tint); }
.aml-term-tab-btn, .aml-term-tab-close {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 4px 8px;
  font-size: var(--aml-small);
}
.aml-term-tab-close { padding-left: 2px; opacity: 0.65; }
.aml-terminal-symbol {
  display: grid;
  place-items: center;
  width: 56px;
  height: 46px;
  border-radius: 11px;
  font: 600 23px var(--aml-font-mono);
  border: 1px solid #405776;
  color: #99bbff;
  background: #1c2a3d;
  margin-bottom: 8px;
}
.aml-term-stage {
  --aml-muted: #adbed5;
  color: #e6edf3;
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
  background: rgba(10, 20, 40, 0.44);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9999;
  padding: 20px;
}
.aml-modal {
  overflow-y: auto;
  box-shadow: 0 22px 70px #09173140;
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
.aml-modal-head, .aml-modal-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.aml-modal-btns { display: flex; flex-wrap: wrap; gap: 8px; }
.aml-modal .aml-code-editor {
  width: 100%;
  height: 400px;
  box-sizing: border-box;
  font-family: var(--aml-font-mono);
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
  font-size: var(--aml-font-size);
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
  font-size: var(--aml-small);
  line-height: 1.3;
}
.aml-span-2 { grid-column: 1 / -1; }
.aml-empty-state h3 { font-size: calc(var(--aml-font-size) + 5px); margin: 0; }
.aml-empty-state p { max-width: 32em; margin: 0 0 6px; line-height: 1.8; font-size: var(--aml-font-size); }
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
  max-width: 100%;
  flex-wrap: wrap;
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
  font-size: var(--aml-font-size);
  font-weight: 500;
  transition: background var(--aml-motion), color var(--aml-motion);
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
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
  gap: 16px;
  align-items: stretch;
}
.aml-center-grid .aml-card-head { min-height: 41px; }
.aml-center-grid .aml-card > p { margin: 0 0 4px; line-height: 1.7; font-size: var(--aml-font-size); }
.aml-center-grid .aml-tag { background: var(--aml-surface); }
.aml-settings-grid .aml-hint-box { margin-top: auto; }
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
  font-size: calc(var(--aml-font-size) + 3px);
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
  font-size: var(--aml-small);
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
/* Adapt to the actual plugin pane, including the embedded control center. */
[data-aml-session-view], .aml-center-embed, .aml-center-page { container-type: inline-size; }
.aml-center-embed { min-width: 0; }
.aml-settings-grid > .aml-card { container-type: inline-size; }
@container (max-width: 980px) {
  .aml-flow-split { flex-direction: column; }
  .aml-flow-param-pane { flex: 0 0 43%; border-left: 0; border-top: 1px solid var(--aml-border); }
  .aml-flow-param-pane .aml-param-stack { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); }
  .aml-flow-shell .aml-rail { flex-basis: 176px; }
}
@container (max-width: 690px) {
  .aml-flow-shell, .aml-jobs-shell, .aml-conn-shell { flex-direction: column; }
  .aml-rail, .aml-flow-shell .aml-rail, .aml-conn-rail { flex: none; border-right: 0; border-bottom: 1px solid var(--aml-border); }
  .aml-rail-header { padding: 8px 12px; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; }
  .aml-rail-list, .aml-conn-list { flex-direction: row; overflow: auto; padding: 6px 10px; }
  .aml-rail-item { width: auto; max-width: 75%; }
  .aml-rail-item .aml-rail-text { display: block; white-space: nowrap; }
  .aml-job-item { width: min(280px, 84%); }
  .aml-conn-list { flex-direction: column; max-height: 32vh; }
  .aml-conn-card { width: 100%; }
  .aml-jobs-main, .aml-flow-param-pane { padding: 10px; }
  .aml-flow-param-pane { flex-basis: 41%; }
  .aml-dag-options { padding-block: 4px; }
  .aml-dag-legend { gap: 6px; font-size: 11px; }
  .aml-dag-toolbar { padding: 7px 9px; }
  .aml-center-embed { min-height: 420px; }
}
@container (max-width: 275px) {
  .aml-card .aml-form-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 540px) {
  .aml-modal-backdrop { padding: 8px; }
  .aml-modal .aml-form-grid { grid-template-columns: minmax(0, 1fr); }
}

.aml-mode-pill {
  --aml-mode-bg: #fff;
  --aml-mode-fg: #202631;
  --aml-mode-border: #a8b2c1;
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--aml-mode-border);
  background: var(--aml-mode-bg);
  color: var(--aml-mode-fg);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.aml-mode-pill[data-state="unknown"] {
  --aml-mode-bg: color-mix(in srgb, var(--aml-muted) 20%, var(--aml-card));
  --aml-mode-fg: var(--aml-text);
  --aml-mode-border: var(--aml-muted);
  border-style: dashed;
}
.aml-mode-pill[data-state="unknown"]::after { content: "?"; }
.aml-mode-pill[data-state="unknown"][aria-busy="true"]::after { content: "…"; }
.aml-mode-pill:is([data-state="enabled"], [data-state="completed"]) {
  --aml-mode-bg: #2457d5;
  --aml-mode-fg: #fff;
  --aml-mode-border: #2457d5;
}
.aml-mode-pill:is([data-state="ready"], [data-state="running"]) {
  --aml-mode-bg: #147a39;
  --aml-mode-fg: #fff;
  --aml-mode-border: #147a39;
  --aml-mode-glow: #43d776;
}
.aml-mode-pill[data-state="exception"] {
  --aml-mode-bg: #f4cb48;
  --aml-mode-fg: #362900;
  --aml-mode-border: #a77608;
  --aml-mode-glow: #f4c247;
}
.aml-mode-pill[data-state="completed"] {
  --aml-mode-border: #45df7d;
  box-shadow: 0 0 0 1px var(--aml-mode-border);
}
.aml-mode-pill:is([data-state="running"], [data-state="exception"])::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  pointer-events: none;
  box-shadow: 0 0 0 3px var(--aml-mode-glow), inset 0 0 4px var(--aml-mode-glow);
  animation: aml-mode-breathe 2.2s ease-in-out infinite;
}
@keyframes aml-mode-breathe {
  0%, 100% { opacity: 0.12; }
  50% { opacity: 0.64; }
}
.aml-mode-pill:not(:disabled):not([aria-disabled="true"]):hover {
  background: color-mix(in srgb, var(--aml-mode-bg) 94%, var(--aml-mode-fg));
}
.aml-mode-pill:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--aml-accent));
  outline-offset: 3px;
}
.aml-mode-pill:is(:disabled, [aria-disabled="true"]) { cursor: not-allowed; }
.aml-mode-pill[aria-busy="true"] { cursor: progress; }
${PARAM_REVIEW_CSS}
${PREVIEW_CSS}
${TRANSFER_CSS}
@media (prefers-reduced-motion: reduce) {
  body { --aml-motion: 0s; --aml-composer-motion: 0s; }
  .aml-mode-pill, .aml-composer-chevron, .aml-input, .aml-textarea, .aml-node-fill { transition: none; }
  .aml-composer-disclosure:hover .aml-composer-chevron,
  ${composerSeat}:has([data-aml-composer-disclosure="collapsed"]) ${composerParts} { transform: none; }
  .aml-mode-pill:is([data-state="running"], [data-state="exception"])::after { animation: none; opacity: 0.38; }
}
@media (forced-colors: active) {
  .aml-node-fill { display: none; }
  .aml-dag-node.is-selected, .aml-dag-mini-node.is-selected, .aml-job-item.is-selected, .aml-rail-item.is-selected { outline: 2px solid Highlight; }
  .aml-dag-edge .aml-wire-line { stroke: CanvasText; opacity: 1; }
  .aml-dag-edge.is-active .aml-wire-line { stroke: Highlight; }
  .aml-dag-badge, .aml-dag-tool, .aml-dag-edge-label { border: 1px solid CanvasText; }
  .aml-dag-node.aml-tone-error, .aml-dag-node.aml-tone-missing_input, .aml-dag-node.aml-tone-needs_env { border-style: dashed; }
  .aml-mode-pill { border-color: ButtonText; }
  .aml-mode-pill[aria-pressed="true"] { border-color: Highlight; }
  .aml-mode-pill:focus-visible { outline-color: Highlight; }
}
`
