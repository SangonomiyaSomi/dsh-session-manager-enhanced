/**
 * dsh-session-manager-enhanced — Client half.
 *
 * A pinned sidebar panel plus a management page: list every Session across
 * workspaces (archived and untitled included), select many, move them to
 * another workspace, archive/unarchive, delete with confirmation, export as
 * .zip / .tar.gz and import such a package into a workspace. A second tab
 * rescues composer drafts stored in localStorage (including drafts that belong
 * to untitled or already hidden sessions).
 *
 * The same operations are also contributed to the built-in context menus of
 * Session rows (move / archive / back up / delete) and Workspace rows (import),
 * so the sidebar itself can drive them without opening the page.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-manager-enhanced',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    let createPortal = null;
    try { createPortal = require('react-dom').createPortal; } catch { createPortal = null; }

    const PANEL_ID = 'dsh-session-manager-enhanced';
    const API_BASE = '/api/session-manager-enhanced/';
    const DRAFT_PREFIX = 'dsh.conversation.';
    const STYLE_ID = 'dsh-session-manager-enhanced-style';
    const VIEW_STORE_KEY = 'dsh.workspace.view.v5';
    const FLAT_ORDER_ACCOUNT_KEY = '__flat_session_order__';

    let pluginCtx = null;
    let appLocale = 'zh';
    let toastTimer = null;
    let preferencesMirror = null;
    let startupRepairNotified = false;

    // ------------------------------------------------------------------
    // Localization (the panel follows the harness language setting).
    // ------------------------------------------------------------------

    // Runtime UI copy is fully maintained in Simplified Chinese and English.
    // DSH can also be set to other locales; unsupported UI copy deliberately
    // falls back to English instead of consulting the browser language again,
    // so the panel keeps matching the language chosen inside DSH.
    function normalizeUiLocale(value) {
      const raw = String(value || '').trim().toLowerCase().replace(/_/g, '-');
      if (!raw) return '';
      if (raw === 'zh' || raw.indexOf('zh-') === 0) return 'zh';
      return 'en';
    }

    function syncLocale() {
      let next = '';
      try {
        const locale = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('locale') : null;
        const snapshot = locale && typeof locale.getLocale === 'function' ? locale.getLocale() : null;
        const active = snapshot && typeof snapshot.active === 'string' ? snapshot.active : '';
        if (active) next = normalizeUiLocale(active);
      } catch { /* locale service not ready */ }
      if (!next) {
        const nav = typeof navigator !== 'undefined' ? String(navigator.language || '').toLowerCase() : '';
        next = nav ? normalizeUiLocale(nav) : 'zh';
      }
      const changed = appLocale !== next;
      appLocale = next;
      return changed;
    }

    function followLocaleChanges() {
      try {
        const locale = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('locale') : null;
        if (!locale || typeof locale.subscribe !== 'function') return undefined;
        let active = true;
        const off = locale.subscribe(function () {
          if (!active) return;
          if (syncLocale()) {
            setState({ localeRevision: (Number(store.state.localeRevision) || 0) + 1 });
          }
        });
        return function () {
          active = false;
          if (typeof off === 'function') {
            try { off(); } catch { /* already disposed */ }
          }
        };
      } catch { return undefined; }
    }

    function L(zh, en) {
      syncLocale();
      return appLocale === 'en' ? en : zh;
    }

    // ------------------------------------------------------------------
    // Styles. Theme tokens only; no primitives are imported.
    // ------------------------------------------------------------------

    const CSS = [
      '.dsme-page { height: 100%; overflow: auto; box-sizing: border-box; padding: 20px 24px 44px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); }',
      '.dsme-shell { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }',
      '.dsme-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }',
      '.dsme-brand { display: flex; align-items: center; gap: 10px; min-width: 0; }',
      '.dsme-title { font-size: 18px; font-weight: 650; letter-spacing: 0.2px; }',
      '.dsme-sub { margin-top: 2px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }',
      '.dsme-head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }',
      '.dsme-chip { font-size: 11px; padding: 1px 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }',
      '.dsme-btn { appearance: none; display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 7px; padding: 6px 11px; font: inherit; font-size: 12.5px; line-height: 1.2; cursor: pointer; white-space: nowrap; }',
      '.dsme-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsme-btn:disabled { opacity: 0.45; cursor: not-allowed; }',
      '.dsme-btn.primary { background: var(--dsw-alias-button-primary-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); }',
      '.dsme-btn.primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }',
      '.dsme-btn.danger { color: var(--dsw-alias-state-error-primary); }',
      '.dsme-btn.small { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }',
      '.dsme-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--dsw-alias-border-l1); }',
      '.dsme-tab { border: 0; background: none; color: var(--dsw-alias-label-secondary); padding: 8px 10px; margin-bottom: -1px; border-bottom: 2px solid transparent; font: inherit; font-size: 13px; cursor: pointer; }',
      '.dsme-tab:hover { color: var(--dsw-alias-label-primary); }',
      '.dsme-tab.active { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-brand-primary); font-weight: 600; }',
      '.dsme-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.dsme-input, .dsme-select { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); border-radius: 7px; padding: 6px 9px; min-height: 32px; box-sizing: border-box; font: inherit; font-size: 12.5px; }',
      '.dsme-input:focus, .dsme-select:focus { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }',
      '.dsme-input.search { width: 228px; }',
      '.dsme-grow { flex: 1 1 280px; min-width: 0; }',
      '.dsme-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); cursor: pointer; user-select: none; }',
      '.dsme-spacer { flex: 1; }',
      '.dsme-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }',
      '.dsme-sel { font-size: 12px; color: var(--dsw-alias-label-secondary); }',
      '.dsme-table { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; overflow-x: auto; overflow-y: hidden; background: var(--dsw-alias-bg-layer-1); }',
      '.dsme-row { display: grid; grid-template-columns: 30px minmax(160px, 1fr) 120px 60px 112px 240px; align-items: center; gap: 8px; padding: 8px 12px; border-top: 1px solid var(--dsw-alias-border-l1); font-size: 12.5px; }',
      '.dsme-row:first-child { border-top: 0; }',
      '.dsme-row.head { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-tertiary); font-size: 11.5px; font-weight: 600; letter-spacing: 0.2px; padding-top: 7px; padding-bottom: 7px; }',
      '.dsme-row.body:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsme-row.body.selected { background: var(--dsw-alias-bg-layer-2); box-shadow: inset 2px 0 0 var(--dsw-alias-brand-primary); }',
      '.dsme-name { display: flex; align-items: center; gap: 6px; min-width: 0; font-weight: 550; }',
      '.dsme-name .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.dsme-name-column { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
      '.dsme-owner { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-tertiary); }',
      '.dsme-badge { flex-shrink: 0; font-size: 10px; font-weight: 600; padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }',
      '.dsme-badge.running { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }',
      '.dsme-badge.held { border-style: dashed; }',
      '.dsme-running-actions { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); align-items: center; gap: 6px; white-space: nowrap; min-width: 0; }',
      '.dsme-running-actions .dsme-btn { justify-content: center; padding-left: 4px; padding-right: 4px; }',
      '.dsme-running-actions .dsme-btn.danger { border-color: var(--dsw-alias-state-error-primary); }',
      '.dsme-file-location { justify-content: center; width: 100%; padding-left: 3px; padding-right: 3px; font-size: 11px; }',
      '.dsme-badge.archived { color: var(--dsw-alias-label-tertiary); }',
      '.dsme-badge.untitled { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }',
      '.dsme-badge.subagent { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      '.dsme-muted { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.dsme-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.dsme-empty { padding: 32px 12px; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 12.5px; }',
      '.dsme-hint { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); line-height: 1.5; }',
      '.dsme-error { border: 1px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); border-radius: 8px; padding: 8px 11px; font-size: 12px; }',
      '.dsme-drafts { display: flex; flex-direction: column; gap: 10px; }',
      '.dsme-draft { display: flex; flex-direction: column; gap: 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-1); }',
      '.dsme-draft-text { font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; max-height: 96px; overflow: hidden; }',
      '.dsme-draft-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-tertiary); }',
      '.dsme-sync { display: flex; flex-direction: column; gap: 12px; }',
      '.dsme-card { display: flex; flex-direction: column; gap: 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 12px 14px; background: var(--dsw-alias-bg-layer-1); }',
      '.dsme-card-title { font-size: 12.5px; font-weight: 650; color: var(--dsw-alias-label-primary); }',
      '.dsme-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; }',
      '.dsme-grid .full { grid-column: 1 / -1; }',
      '.dsme-inline { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.dsme-workspaces { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 6px 12px; max-height: 190px; overflow: auto; padding: 8px 10px; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 8px; }',
      '.dsme-status { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 8px 14px; font-size: 12px; color: var(--dsw-alias-label-secondary); }',
      '.dsme-status b { font-weight: 600; color: var(--dsw-alias-label-primary); }',
      '.dsme-result { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 11px; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; }',
      '.dsme-pending-deletions { display: flex; flex-direction: column; gap: 6px; min-width: 0; }',
      '.dsme-pending-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }',
      '.dsme-pending-scroll { max-height: 300px; overflow: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }',
      '.dsme-pending-table { min-width: 920px; }',
      '.dsme-pending-row { display: grid; grid-template-columns: minmax(190px, 1.15fr) minmax(110px, 0.65fr) minmax(230px, 1.35fr) 146px 158px; align-items: start; gap: 10px; padding: 7px 10px; border-top: 1px solid var(--dsw-alias-border-l1); font-size: 12px; color: var(--dsw-alias-label-secondary); }',
      '.dsme-pending-row:first-child { border-top: 0; }',
      '.dsme-pending-row.head { position: sticky; top: 0; z-index: 1; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-tertiary); font-size: 11px; font-weight: 600; }',
      '.dsme-pending-row .name { min-width: 0; color: var(--dsw-alias-label-primary); font-weight: 550; overflow-wrap: anywhere; }',
      '.dsme-pending-row .name .dsme-mono { margin-top: 2px; font-weight: 400; }',
      '.dsme-pending-row .workspace { min-width: 0; overflow-wrap: anywhere; }',
      '.dsme-pending-row .when { white-space: nowrap; }',
      '.dsme-pending-row .action { display: flex; justify-content: flex-end; align-items: center; }',
      '.dsme-pending-reveal { justify-content: center; white-space: nowrap; }',
      '.dsme-path { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; color: var(--dsw-alias-label-secondary); word-break: break-all; }',
      '.dsme-folder-list { display: flex; flex-direction: column; gap: 2px; max-height: 260px; overflow: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 4px; }',
      '.dsme-folder { appearance: none; display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; border: 0; background: none; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; padding: 6px 8px; border-radius: 6px; cursor: pointer; }',
      '.dsme-folder:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsme-folder:disabled { opacity: 0.5; cursor: default; }',
      '.dsme-list-empty { padding: 14px 8px; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 12px; }',
      '.dsme-overlay { position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0, 0, 0, 0.38); }',
      '.dsme-modal { width: min(560px, 100%); max-height: calc(100vh - 48px); overflow: auto; display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.3); }',
      '.dsme-modal.wide { width: min(920px, 100%); }',
      '.dsme-modal-head { padding: 14px 16px 6px; font-size: 14.5px; font-weight: 650; }',
      '.dsme-modal-body { display: flex; flex-direction: column; gap: 10px; padding: 6px 16px 14px; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }',
      '.dsme-modal-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--dsw-alias-border-l1); }',
      '.dsme-preview-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 11.5px; color: var(--dsw-alias-label-tertiary); }',
      '.dsme-preview-stream { display: flex; flex-direction: column; gap: 9px; max-height: 58vh; overflow: auto; padding: 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }',
      '.dsme-preview-msg { border-left: 3px solid var(--dsw-alias-border-l1); border-radius: 4px; padding: 5px 10px; min-width: 0; }',
      '.dsme-preview-msg.user { border-left-color: var(--dsw-alias-brand-primary); }',
      '.dsme-preview-msg.assistant { border-left-color: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); }',
      '.dsme-preview-msg.tool { border-left-color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-border-l1)); opacity: 0.92; }',
      '.dsme-preview-msg.error { border-left-color: var(--dsw-alias-state-error-primary); }',
      '.dsme-preview-label { font-size: 11px; font-weight: 650; color: var(--dsw-alias-label-tertiary); margin-bottom: 3px; }',
      '.dsme-preview-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; line-height: 1.55; color: var(--dsw-alias-label-primary); }',
      '.dsme-preview-tool { font-size: 12px; color: var(--dsw-alias-label-secondary); }',
      '.dsme-preview-tool summary { cursor: pointer; color: var(--dsw-alias-label-secondary); }',
      '.dsme-preview-tool pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 0; padding: 7px 9px; border-radius: 5px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: 11.5px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; }',
      '.dsme-field { display: flex; flex-direction: column; gap: 5px; }',
      '.dsme-field .lbl { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }',
      '.dsme-toast-wrap { position: fixed; left: 50%; bottom: 28px; z-index: 2147483001; transform: translateX(-50%); display: flex; flex-direction: column; align-items: center; gap: 8px; pointer-events: none; }',
      '.dsme-toast { pointer-events: auto; max-width: 640px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; padding: 9px 14px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12.5px; box-shadow: 0 10px 26px rgba(0, 0, 0, 0.25); }',
      '.dsme-toast.error { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }',
      '.dsme-toast.warn { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }',
      '.dsme-busy { position: fixed; inset: 0; z-index: 2147483002; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.22); }',
      '.dsme-busy-card { display: flex; align-items: center; gap: 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 14px 18px; background: var(--dsw-alias-bg-layer-1); font-size: 13px; }',
      '.dsme-spinner { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--dsw-alias-border-l2); border-top-color: var(--dsw-alias-brand-primary); animation: dsme-spin 0.8s linear infinite; }',
      '@keyframes dsme-spin { to { transform: rotate(360deg); } }',
      '.dsme-merge-order { display: flex; flex-direction: column; gap: 6px; }',
      '.dsme-merge-item { display: flex; align-items: center; gap: 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 5px 8px; background: var(--dsw-alias-bg-layer-2); }',
      '.dsme-merge-item .idx { flex: none; width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); font-size: 10.5px; font-weight: 650; color: var(--dsw-alias-label-secondary); }',
      '.dsme-merge-item .who { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }',
      '.dsme-merge-item .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 550; color: var(--dsw-alias-label-primary); }',
      '.dsme-merge-item .range { font-size: 11px; color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.dsme-merge-item .role { flex: none; font-size: 10.5px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); }',
      '.dsme-merge-item.target { border-color: var(--dsw-alias-brand-primary); }',
      '.dsme-merge-item.target .role { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      '.dsme-merge-preview { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }',
    ].join('\n');

    function ensureStyle() {
      if (typeof document === 'undefined') return;
      if (document.getElementById(STYLE_ID)) return;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.setAttribute('data-plugin-css', PANEL_ID);
      style.textContent = CSS;
      document.head.appendChild(style);
    }

    // ------------------------------------------------------------------
    // Small helpers.
    // ------------------------------------------------------------------

    function errorText(error) {
      if (!error) return L('操作失败', 'Operation failed');
      return error.message || String(error);
    }

    function basename(path) {
      if (!path) return '';
      const parts = String(path).split(/[\\/]+/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : '';
    }

    function sessionTitle(session) {
      if (!session) return '';
      const title = typeof session.title === 'string' ? session.title.trim() : '';
      if (title.length > 0) return title;
      const id = typeof session.id === 'string' ? session.id : '';
      const suffix = id.length > 8 ? id.slice(-8) : id;
      if (session.subagent === true) {
        const label = typeof session.subagentLabel === 'string' ? session.subagentLabel.trim() : '';
        if (label.length > 0) return L('子智能体 · ', 'Subagent · ') + label;
        return suffix.length > 0 ? L('子智能体上下文 · ', 'Subagent context · ') + suffix : L('子智能体上下文', 'Subagent context');
      }
      return suffix.length > 0
        ? L('无标题会话 · ', 'Untitled session · ') + suffix
        : L('无标题会话', 'Untitled session');
    }

    function sessionOwnership(session) {
      if (!session || session.subagent !== true) return '';
      const parentId = typeof session.parentSessionId === 'string' ? session.parentSessionId : '';
      if (parentId.length === 0) return L('归属：未记录父会话', 'Belongs to: no parent recorded');
      const shortParent = parentId.length > 8 ? parentId.slice(-8) : parentId;
      if (session.parentExists === false) return L('归属父会话缺失 · ', 'Parent session missing · ') + shortParent;
      const parentTitle = typeof session.parentTitle === 'string' ? session.parentTitle.trim() : '';
      let text = L('归属父会话：', 'Parent session: ') + (parentTitle.length > 0 ? parentTitle : shortParent);
      if (session.rootSessionId && session.rootSessionId !== session.parentSessionId) {
        const rootId = session.rootSessionId;
        const rootTitle = typeof session.rootTitle === 'string' && session.rootTitle.trim().length > 0
          ? session.rootTitle.trim()
          : (rootId.length > 8 ? rootId.slice(-8) : rootId);
        text += L(' → 根会话：', ' → root: ') + rootTitle;
      }
      return text;
    }

    function workspaceLabel(session) {
      if (!session) return '';
      if (typeof session.workspaceTitle === 'string' && session.workspaceTitle.length > 0) return session.workspaceTitle;
      const base = basename(session.cwd);
      return base || L('未关联工作区', 'No workspace');
    }

    function formatBytes(value) {
      if (typeof value !== 'number' || !isFinite(value) || value < 0) return '—';
      if (value < 1024) return value + ' B';
      const units = ['KB', 'MB', 'GB', 'TB'];
      let size = value / 1024;
      let index = 0;
      while (size >= 1024 && index < units.length - 1) { size = size / 1024; index += 1; }
      return (size >= 10 ? size.toFixed(0) : size.toFixed(1)) + ' ' + units[index];
    }

    const dateFormatters = Object.create(null);

    function formatDate(value) {
      if (typeof value !== 'number' || value <= 0) return '—';
      try {
        if (!dateFormatters[appLocale]) {
          dateFormatters[appLocale] = new Intl.DateTimeFormat(appLocale === 'en' ? 'en-US' : 'zh-CN', {
            year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
          });
        }
        return dateFormatters[appLocale].format(new Date(value));
      } catch { return '—'; }
    }

    function formatTimestamp(value) {
      if (typeof value === 'number' && isFinite(value) && value > 0) return formatDate(value);
      if (typeof value !== 'string' || value.length === 0) return '—';
      const time = Date.parse(value);
      if (!isFinite(time)) return value;
      return formatDate(time);
    }

    function platformFormat() {
      const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
      return /Windows/i.test(ua) ? 'zip' : 'targz';
    }

    function filenameFromDisposition(value) {
      if (!value) return null;
      const starred = /filename\*=UTF-8''([^;]+)/i.exec(value);
      if (starred && starred[1]) {
        try { return decodeURIComponent(starred[1]); } catch { return starred[1]; }
      }
      const plain = /filename="?([^";]+)"?/i.exec(value);
      return plain && plain[1] ? plain[1] : null;
    }

    function downloadBlob(blob, filename) {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    }

    // ------------------------------------------------------------------
    // Drafts (same localStorage keys the composer writes).
    // ------------------------------------------------------------------

    function draftKey(sessionId) { return DRAFT_PREFIX + sessionId; }

    function readDraftRaw(sessionId) {
      try { return window.localStorage.getItem(draftKey(sessionId)); } catch { return null; }
    }

    function draftTextOf(raw) {
      if (!raw) return '';
      try {
        const parsed = JSON.parse(raw);
        const draft = parsed && parsed.draft;
        if (typeof draft === 'string') return draft;
        if (draft && typeof draft.text === 'string') return draft.text;
      } catch { /* not JSON */ }
      return '';
    }

    function readDrafts() {
      const out = [];
      try {
        const storage = window.localStorage;
        const total = storage.length;
        for (let index = 0; index < total && index < 2000; index += 1) {
          const key = storage.key(index);
          if (!key || key.indexOf(DRAFT_PREFIX) !== 0) continue;
          const sessionId = key.slice(DRAFT_PREFIX.length);
          if (!sessionId) continue;
          const raw = storage.getItem(key);
          // Skip oversized values instead of parsing them: a huge historical
          // draft must never be able to stall or exhaust the renderer while
          // the management page is open.
          if (!raw || raw.length > 4 * 1024 * 1024) continue;
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { continue; }
          const draft = parsed && parsed.draft;
          let text = '';
          if (typeof draft === 'string') text = draft;
          else if (draft && typeof draft.text === 'string') text = draft.text;
          if (!text || !text.trim()) continue;
          let at = 0;
          const view = parsed && parsed.view;
          if (view && typeof view === 'object') {
            const stamp = typeof view.updatedAt === 'number' ? view.updatedAt : view.at;
            if (typeof stamp === 'number') at = stamp;
          }
          out.push({ key: key, sessionId: sessionId, text: text, length: text.length, at: at });
        }
      } catch { /* localStorage unavailable */ }
      out.sort(function (a, b) { return b.at - a.at; });
      return out;
    }

    // ------------------------------------------------------------------
    // Host API.
    // ------------------------------------------------------------------

    async function readJsonResponse(response) {
      let text = '';
      try { text = await response.text(); } catch { return null; }
      if (!text) return null;
      try { return JSON.parse(text); } catch { return null; }
    }

    function apiError(response, payload) {
      const detail = payload && payload.error ? payload.error : null;
      const error = new Error(detail && detail.message ? detail.message : ('HTTP ' + response.status));
      error.code = detail && detail.code ? detail.code : ('http-' + response.status);
      return error;
    }

    async function postJson(path, body) {
      const response = await fetch(API_BASE + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      const payload = await readJsonResponse(response);
      if (!response.ok || !payload || payload.ok === false) throw apiError(response, payload);
      return payload;
    }

    // ------------------------------------------------------------------
    // View preferences bridge (sort mode, manual order).
    // DSH keeps the sidebar's manual order in the renderer-local store
    // `dsh.workspace.view.v5`; pinned membership lives in the host registry.
    // ------------------------------------------------------------------

    function readViewStateEntry() {
      try {
        const storage = window.localStorage;
        if (!storage || typeof storage.getItem !== 'function') return { raw: null, value: null };
        const raw = storage.getItem(VIEW_STORE_KEY);
        if (!raw) return { raw: null, value: null };
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return { raw: null, value: null };
        return { raw: raw, value: value };
      } catch { return { raw: null, value: null }; }
    }

    function readViewState() {
      return readViewStateEntry().value;
    }

    function writeViewStateEntry(value) {
      try {
        const storage = window.localStorage;
        if (!storage || typeof storage.setItem !== 'function') return false;
        storage.setItem(VIEW_STORE_KEY, JSON.stringify(value));
        return true;
      } catch { return false; }
    }

    function comparableFsPath(value) {
      return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    }

    function preferenceIdList(value) {
      const out = [];
      const seen = new Set();
      if (!Array.isArray(value)) return out;
      for (const item of value) {
        if (typeof item !== 'string') continue;
        const id = item.trim();
        if (!id || id.length > 512 || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
      return out;
    }

    // Map the peer's portable workspace accounts onto this device's workspace
    // UUIDs. Exact canonical path first; when the peer workspace does not exist
    // here (for example sessions restored into a fallback workspace), match by
    // session membership. Several peer workspaces collapsing into one local
    // fallback workspace are merged using the peer's flat order.
    function mapRemoteWorkspaceOrders(snapshot, workspaces, sessions) {
      const result = {};
      const accounts = snapshot && snapshot.accounts && typeof snapshot.accounts === 'object' ? snapshot.accounts : {};
      const remoteWorkspaces = accounts.workspaces && typeof accounts.workspaces === 'object' ? accounts.workspaces : {};
      const localWorkspaces = Array.isArray(workspaces) ? workspaces.filter(function (item) { return item && typeof item.id === 'string'; }) : [];
      const members = new Map();
      for (const workspace of localWorkspaces) {
        const set = new Set();
        if (Array.isArray(workspace.sessionIds)) for (const id of workspace.sessionIds) if (typeof id === 'string') set.add(id);
        members.set(workspace.id, set);
      }
      for (const session of (Array.isArray(sessions) ? sessions : [])) {
        if (!session || typeof session.id !== 'string' || typeof session.workspaceId !== 'string') continue;
        const set = members.get(session.workspaceId);
        if (set) set.add(session.id);
      }
      const candidates = new Map();
      const addCandidate = function (workspaceId, order) {
        if (!candidates.has(workspaceId)) candidates.set(workspaceId, []);
        candidates.get(workspaceId).push(order);
      };
      const exact = new Set();
      for (const [key, account] of Object.entries(remoteWorkspaces)) {
        if (!account || typeof account !== 'object') continue;
        const order = preferenceIdList(account.sessionIds);
        const pathKey = comparableFsPath(account.path);
        if (!pathKey) continue;
        const local = localWorkspaces.find(function (item) { return comparableFsPath(item.path) === pathKey; });
        if (!local) continue;
        addCandidate(local.id, order);
        exact.add(key);
      }
      for (const [key, account] of Object.entries(remoteWorkspaces)) {
        if (exact.has(key) || !account || typeof account !== 'object') continue;
        const order = preferenceIdList(account.sessionIds);
        if (order.length === 0) continue;
        let bestId = null;
        let bestScore = 0;
        for (const workspace of localWorkspaces) {
          const set = members.get(workspace.id);
          if (!set || set.size === 0) continue;
          let score = 0;
          for (const id of order) if (set.has(id)) score += 1;
          if (score > bestScore) { bestScore = score; bestId = workspace.id; }
        }
        if (bestId) addCandidate(bestId, order);
      }
      const remoteFlat = preferenceIdList(accounts.flat);
      for (const [workspaceId, lists] of candidates.entries()) {
        if (lists.length === 1) {
          result[workspaceId] = lists[0].slice();
          continue;
        }
        const union = [];
        const seen = new Set();
        for (const list of lists) {
          for (const id of list) {
            if (seen.has(id)) continue;
            seen.add(id);
            union.push(id);
          }
        }
        if (remoteFlat.length > 0) {
          const ordered = remoteFlat.filter(function (id) { return seen.has(id); });
          const orderedSet = new Set(ordered);
          result[workspaceId] = ordered.concat(union.filter(function (id) { return !orderedSet.has(id); }));
        } else {
          result[workspaceId] = union;
        }
      }
      return result;
    }

    /**
     * Merge a shared preference snapshot into this browser's view state.
     * Only the sort mode and saved manual orders are replaced; grouping,
     * expansion and archive-filter choices stay local. The live view store
     * has already hydrated, so the caller asks the user to refresh the UI.
     */
    function applyRemoteViewPreferences(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return { changed: false };
      const entry = readViewStateEntry();
      const local = entry.value || { groupBy: 'workspace', orderBy: 'updated', groupExpansion: {}, sessionOrderByAccount: {}, archivedFilter: 'default' };
      const next = Object.assign({}, local);
      const orderBy = snapshot.orderBy === 'manual' ? 'manual' : 'updated';
      next.orderBy = orderBy;
      if (orderBy === 'updated') {
        next.sessionOrderByAccount = {};
      } else {
        const existing = local.sessionOrderByAccount && typeof local.sessionOrderByAccount === 'object' && !Array.isArray(local.sessionOrderByAccount) ? local.sessionOrderByAccount : {};
        const accounts = Object.assign({}, existing);
        const mapped = mapRemoteWorkspaceOrders(snapshot, store.state.workspaces, store.state.sessions);
        for (const [workspaceId, order] of Object.entries(mapped)) accounts[workspaceId] = order;
        const remoteAccounts = snapshot.accounts && typeof snapshot.accounts === 'object' ? snapshot.accounts : {};
        if (Array.isArray(remoteAccounts.flat)) accounts[FLAT_ORDER_ACCOUNT_KEY] = preferenceIdList(remoteAccounts.flat);
        if (Array.isArray(remoteAccounts.ungrouped)) accounts[''] = preferenceIdList(remoteAccounts.ungrouped);
        next.sessionOrderByAccount = accounts;
      }
      const previousOrders = local.sessionOrderByAccount && typeof local.sessionOrderByAccount === 'object' ? local.sessionOrderByAccount : {};
      const changed = !entry.raw || local.orderBy !== next.orderBy || JSON.stringify(previousOrders) !== JSON.stringify(next.sessionOrderByAccount || {});
      if (!changed) return { changed: false };
      const written = writeViewStateEntry(next);
      return { changed: written, written: written };
    }

    function createPreferencesMirror() {
      let lastRaw = null;
      let busy = false;
      let lastPendingCheck = 0;
      const bridge = { sync: async function () { return false; }, reset: function () { lastRaw = null; }, pullPending: async function () { return false; }, dispose: function () {} };
      if (typeof window === 'undefined' || typeof fetch !== 'function' || !window.localStorage || typeof window.setInterval !== 'function') return bridge;

      const sync = async function (force, confirm) {
        const entry = readViewStateEntry();
        if (!entry.value) return false;
        const raw = JSON.stringify(entry.value);
        if (!force && raw === lastRaw) return false;
        if (busy) return false;
        busy = true;
        try {
          const payload = await postJson('sync/preferences/mirror', { view: entry.value, confirm: confirm === true });
          if (payload && payload.ok) {
            lastRaw = raw;
            return true;
          }
        } catch { /* host may not be ready yet; the next poll retries */ } finally { busy = false; }
        return false;
      };

      const pullPending = async function () {
        if (busy) return false;
        busy = true;
        try {
          const payload = await postJson('sync/preferences/pending', {});
          const snapshot = payload && payload.preferences;
          if (!snapshot) return false;
          if (!store.state.loaded) await refresh().catch(function () {});
          const applied = applyRemoteViewPreferences(snapshot);
          await postJson('sync/preferences/ack', {}).catch(function () {});
          lastRaw = null;
          busy = false;
          await sync(true, true);
          if (applied.changed && applied.written) {
            // DSH keeps the live view in memory and rewrites localStorage on
            // its next UI update, which can overwrite the entry written
            // before the mirror round-trip above. Re-assert the restored order
            // and reload immediately so the store hydrates from it. Only
            // applying restored/updated shared preferences reaches this path.
            applyRemoteViewPreferences(snapshot);
            try {
              toast(L('已从同步仓库还原排序与置顶，正在刷新界面以应用', 'Sort order and pinned sessions were restored from the sync repository. Refreshing the UI to apply them.'));
            } catch { /* toast is optional */ }
            try { window.location.reload(); } catch { /* ignore reload failure */ }
            return true;
          }
          if (applied.changed) {
            try {
              toast(L('已从同步仓库还原排序与置顶，刷新界面后生效', 'Sort order and pinned sessions were restored from the sync repository. Refresh the UI to apply them.'));
            } catch { /* toast is optional */ }
          }
          return true;
        } catch {
          return false;
        } finally { busy = false; }
      };

      bridge.sync = sync;
      bridge.pullPending = pullPending;
      const timer = window.setInterval(function () {
        sync(false).catch(function () {});
        const now = Date.now();
        if (now - lastPendingCheck >= 5000 && !busy) {
          lastPendingCheck = now;
          pullPending().catch(function () {});
        }
      }, 1500);
      bridge.dispose = function () { try { window.clearInterval(timer); } catch { /* ignore */ } };
      return bridge;
    }

    // ------------------------------------------------------------------
    // Store.
    // ------------------------------------------------------------------

    const initialState = {
      sessions: [],
      workspaces: [],
      version: '',
      loading: false,
      loaded: false,
      error: null,
      selection: [],
      tab: 'sessions',
      query: '',
      // Subagent contexts are hidden by default so they do not crowd ordinary
      // conversations; the toolbar checkbox reveals them (and their owners).
      showSubagentSessions: false,
      workspaceId: '',
      showArchived: false,
      dialog: null,
      busy: null,
      toast: null,
      sync: null,
      syncLoading: false,
      syncError: null,
      cache: null,
      cacheCleaning: false,
      revealing: null,
      revealingBackup: null,
    };

    const store = { state: initialState, listeners: new Set() };

    function emit() {
      for (const listener of Array.from(store.listeners)) {
        try { listener(); } catch { /* keep other listeners alive */ }
      }
    }

    function subscribe(listener) {
      store.listeners.add(listener);
      return function () { store.listeners.delete(listener); };
    }

    function setState(patch) {
      store.state = Object.assign({}, store.state, patch);
      emit();
    }

    function useStore() {
      const pair = React.useState(store.state);
      const snapshot = pair[0];
      const setSnapshot = pair[1];
      React.useEffect(function () {
        const off = subscribe(function () { setSnapshot(store.state); });
        setSnapshot(store.state);
        return off;
      }, []);
      return snapshot;
    }

    function toast(message, tone) {
      setState({ toast: { id: Date.now() + Math.random(), message: message, tone: tone || 'info' } });
      if (toastTimer) window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(function () { setState({ toast: null }); }, 4600);
    }

    // The host repairs duplicate workspace accounting once at startup and
    // returns that report with the first list. Tell the user what changed and
    // where the original went; unresolved conflicts are only a warning.
    function notifyStartupRepair(report) {
      if (startupRepairNotified || !report || typeof report !== 'object') return;
      const repaired = Array.isArray(report.repaired) ? report.repaired : [];
      const unresolved = Array.isArray(report.unresolved) ? report.unresolved : [];
      const backup = typeof report.backupFile === 'string' ? report.backupFile.split(/[\\/]/).pop() : '';
      if (report.status === 'repaired' || report.status === 'partial') {
        startupRepairNotified = true;
        let removed = 0;
        for (const item of repaired) {
          const entries = Array.isArray(item.removedFrom) ? item.removedFrom : [];
          for (const entry of entries) removed += Number(entry && entry.removed) || 0;
          removed += Number(item.removedDuplicatesFromKept) || 0;
        }
        let zh = '启动时已自动修复工作区登记：清理了 ' + removed + ' 条重复的会话归属（涉及 ' + repaired.length + ' 个会话）';
        let en = 'Startup repair cleaned ' + removed + ' duplicate workspace assignment(s) for ' + repaired.length + ' session(s)';
        if (backup) {
          zh += '；原文件已备份为 ' + backup;
          en += '; the original was backed up as ' + backup;
        }
        if (unresolved.length > 0) {
          zh += '；另有 ' + unresolved.length + ' 项冲突无法安全判定，未作改动，请查看 DSH 日志';
          en += '; ' + unresolved.length + ' further conflict(s) could not be resolved safely and were left unchanged; see the DSH log';
        }
        toast(L(zh, en), unresolved.length > 0 ? 'warn' : 'info');
        return;
      }
      startupRepairNotified = true;
      if (report.status === 'unresolved') {
        toast(L('启动修复发现 ' + unresolved.length + ' 项重复的工作区登记，但无法从会话日志安全判定归属，workspace.json 未改动；请查看 DSH 日志',
          'Startup repair found ' + unresolved.length + ' duplicate workspace assignment(s) it could not attribute safely from the session logs; workspace.json was left unchanged; see the DSH log'), 'warn');
        return;
      }
      const reason = typeof report.reason === 'string' && report.reason ? report.reason : String(report.status || 'unknown');
      toast(L('启动时自动修复 workspace.json 未完成（' + reason + '），请查看 DSH 日志',
        'The startup workspace.json repair did not complete (' + reason + '); see the DSH log'), 'warn');
    }

    function openDialog(dialog) {
      setState({ dialog: Object.assign({ key: String(Date.now()) + '-' + Math.random() }, dialog) });
      // Context-menu actions can open a dialog before the manager page has
      // ever been mounted, so the shared store may still be empty. Load the
      // session/workspace snapshot now; the dialog re-renders when it lands.
      if (!store.state.loaded && !store.state.loading) refresh().catch(function () { /* surfaced in page */ });
    }

    function closeDialog() { setState({ dialog: null }); }

    let pendingRefresh = null;

    let pendingSyncRefresh = null;

    function refreshSync() {
      if (pendingSyncRefresh) return pendingSyncRefresh;
      setState({ syncLoading: true });
      pendingSyncRefresh = (async function () {
        try {
          const payload = await postJson('sync/status', {});
          setState({ sync: payload, syncLoading: false, syncError: null });
          return payload;
        } catch (error) {
          setState({ syncLoading: false, syncError: errorText(error) });
          throw error;
        } finally {
          pendingSyncRefresh = null;
        }
      })();
      return pendingSyncRefresh;
    }

    function refresh(options) {
      if (pendingRefresh) {
        if (!options || options.force !== true) return pendingRefresh;
        // A mutation (for example Undo) must not await a list request that was
        // already in flight before the host rewrote the session. Let that
        // snapshot finish, then start one fresh read so the visible rows and
        // available actions reflect the new log immediately.
        return pendingRefresh.catch(function () {}).then(function () { return refresh({ force: true }); });
      }
      setState({ loading: true });
      pendingRefresh = (async function () {
        try {
          const payload = await postJson('list', {});
          const archived = new Set(Array.isArray(payload.archivedSessionIds) ? payload.archivedSessionIds : []);
          const sessions = (Array.isArray(payload.sessions) ? payload.sessions : []).map(function (session) {
            return Object.assign({}, session, { archived: session.archived === true || archived.has(session.id) });
          });
          const ids = new Set(sessions.map(function (session) { return session.id; }));
          setState({
            sessions: sessions,
            workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
            version: typeof payload.version === 'string' ? payload.version : '',
            cache: payload.cache && typeof payload.cache === 'object' ? payload.cache : null,
            loading: false,
            loaded: true,
            error: null,
            selection: store.state.selection.filter(function (id) { return ids.has(id); }),
          });
          notifyStartupRepair(payload.startupRepair);
          return payload;
        } catch (error) {
          setState({ loading: false, loaded: true, error: errorText(error) });
          throw error;
        } finally {
          pendingRefresh = null;
        }
      })();
      return pendingRefresh;
    }

    async function cleanSessionCache() {
      if (store.state.cacheCleaning) return;
      setState({ cacheCleaning: true, busy: { text: L('正在清理孤立缓存…', 'Cleaning orphan caches…') } });
      try {
        const payload = await postJson('cache/clean', {});
        setState({ cacheCleaning: false, cache: payload.cache || null });
        const failed = Array.isArray(payload.failed) ? payload.failed.length : 0;
        let message = L('已清理孤立缓存：删除 ', 'Orphan cache cleanup: removed ')
          + (payload.removed || 0) + L(' 个文件', ' file(s)');
        if (failed > 0) message += L('，', ', ') + failed + L(' 个文件删除失败', ' file(s) failed');
        toast(message, failed > 0 ? 'warn' : 'info');
        await refresh().catch(function () {});
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        setState({ cacheCleaning: false, busy: null });
      }
    }

    function findSession(id) {
      const sessions = store.state.sessions;
      for (let index = 0; index < sessions.length; index += 1) {
        if (sessions[index].id === id) return sessions[index];
      }
      return undefined;
    }

    // Filters shared by every session view. The subagent visibility switch is
    // deliberately not part of this predicate, so the toolbar can count the
    // subagent contexts hidden by that switch under the other active filters.
    function sessionMatchesFilters(state, session) {
      if (session.archived && !state.showArchived) return false;
      if (state.workspaceId === '__none__') {
        if (session.workspaceId) return false;
      } else if (state.workspaceId && session.workspaceId !== state.workspaceId) {
        return false;
      }
      const query = state.query.trim().toLowerCase();
      if (!query) return true;
      const haystack = [
        sessionTitle(session), session.id, session.cwd || '', session.workspaceTitle || '',
        session.subagentLabel || '', session.parentTitle || '', session.rootTitle || '',
        session.parentSessionId || '', session.origin || '',
      ].join(' ').toLowerCase();
      return haystack.indexOf(query) !== -1;
    }

    function visibleSessions(state) {
      return state.sessions.filter(function (session) {
        if (session.subagent === true && state.showSubagentSessions !== true) return false;
        return sessionMatchesFilters(state, session);
      });
    }

    function isDependentSession(session) {
      return Boolean(session && (session.subagent === true || session.origin === 'side'));
    }

    // Ordinary sessions can be stopped while running or released while idle
    // but still live in this DSH process (which may still hold a write
    // handle). A subagent or side context follows its parent's lifecycle.
    function canStopSession(session) {
      return Boolean(session && !isDependentSession(session) && (session.running === true || session.live === true));
    }

    function canUndoSession(session) {
      // A held (idle but still live) ordinary session can be undone in one
      // confirmed step: the undo dialog releases its live hold first.
      // Hosts that report `undoAvailable:false` have no previous completed
      // assistant final answer (for example only one turn remains), so the
      // fixed Undo slot stays rendered but disabled instead of opening a
      // dialog that can only fail.
      // Older hosts do not send the field; keep the optimistic fallback.
      return Boolean(session && !isDependentSession(session) && session.running !== true && session.undoAvailable !== false);
    }

    // Selection rules shared by the toolbar, the header checkbox and the
    // tests. "Select all" covers every currently shown idle row, including
    // subagent contexts when their switch is on. Subagent contexts are never
    // merged, moved or archived on their own; deletion accepts regular
    // sessions plus orphaned subagent contexts (or a selected parent, whose
    // whole context tree is then removed together).
    function sessionSelectionModel(state) {
      const sessions = visibleSessions(state);
      const manageable = sessions.filter(function (session) { return !session.running; });
      const byId = new Map();
      for (const session of state.sessions) byId.set(session.id, session);
      const selectedSet = new Set(state.selection);
      const selectedVisible = manageable.filter(function (session) { return selectedSet.has(session.id); });
      const allSelected = manageable.length > 0 && selectedVisible.length === manageable.length;
      const someSelected = selectedVisible.length > 0 && !allSelected;
      const selectedIds = state.selection.filter(function (id) {
        const session = byId.get(id);
        if (!session || session.running) return false;
        return session.subagent !== true || state.showSubagentSessions === true;
      });
      const regularSelected = selectedIds.filter(function (id) {
        const session = byId.get(id);
        return Boolean(session) && session.subagent !== true;
      });
      const subagentSelectedIds = selectedIds.filter(function (id) {
        const session = byId.get(id);
        return Boolean(session) && session.subagent === true;
      });
      const orphanSelectedIds = subagentSelectedIds.filter(function (id) {
        return byId.get(id).parentExists !== true;
      });
      const deletableRoots = selectedIds.filter(function (id) {
        const session = byId.get(id);
        return Boolean(session) && (session.subagent !== true || session.parentExists !== true);
      });
      const deletableSet = new Set(deletableRoots);
      const coveredSelectedIds = [];
      const blockedSelectedIds = [];
      for (const id of subagentSelectedIds) {
        const session = byId.get(id);
        if (session.parentExists !== true) continue;
        let covered = false;
        let cursor = session;
        const seen = new Set([id]);
        while (cursor && cursor.subagent === true && typeof cursor.parentSessionId === 'string'
          && cursor.parentSessionId.length > 0 && !seen.has(cursor.parentSessionId)) {
          const parentId = cursor.parentSessionId;
          seen.add(parentId);
          if (deletableSet.has(parentId)) { covered = true; break; }
          cursor = byId.get(parentId);
        }
        if (covered) coveredSelectedIds.push(id);
        else blockedSelectedIds.push(id);
      }
      return {
        sessions: sessions,
        manageable: manageable,
        selectedSet: selectedSet,
        selectedVisible: selectedVisible,
        allSelected: allSelected,
        someSelected: someSelected,
        selectedIds: selectedIds,
        regularSelected: regularSelected,
        subagentSelectedIds: subagentSelectedIds,
        orphanSelectedIds: orphanSelectedIds,
        deletableRoots: deletableRoots,
        coveredSelectedIds: coveredSelectedIds,
        blockedSelectedIds: blockedSelectedIds,
        exportable: selectedIds.slice(),
        subagentTotal: state.sessions.filter(function (session) { return session.subagent === true; }).length,
        visibleSubagentCount: sessions.filter(function (session) { return session.subagent === true; }).length,
        hiddenSubagentCount: state.showSubagentSessions === true ? 0 : state.sessions.filter(function (session) {
          return session.subagent === true && sessionMatchesFilters(state, session);
        }).length,
      };
    }

    function selectAllIds(state, checked) {
      const sessions = visibleSessions(state);
      if (checked) {
        const next = new Set(state.selection);
        for (const session of sessions) {
          if (!session.running) next.add(session.id);
        }
        return Array.from(next);
      }
      const visibleIds = new Set(sessions.map(function (session) { return session.id; }));
      return state.selection.filter(function (id) { return !visibleIds.has(id); });
    }

    // Contexts (other than the selected roots themselves) that a permanent
    // deletion of these roots will remove together with them. The dialog uses
    // this to warn about rows that may be hidden by the current filters.
    function dependentContextIds(rootIds, sessions) {
      const roots = new Set(rootIds);
      const childrenByParent = new Map();
      for (const session of sessions || []) {
        if (!isDependentSession(session)) continue;
        const parentId = session.parentSessionId;
        if (typeof parentId !== 'string' || parentId.length === 0) continue;
        const siblings = childrenByParent.get(parentId);
        if (siblings) siblings.push(session.id);
        else childrenByParent.set(parentId, [session.id]);
      }
      const found = [];
      const seen = new Set();
      const queue = Array.from(roots);
      for (let index = 0; index < queue.length; index += 1) {
        for (const childId of childrenByParent.get(queue[index]) || []) {
          if (roots.has(childId) || seen.has(childId)) continue;
          seen.add(childId);
          found.push(childId);
          queue.push(childId);
        }
      }
      return found;
    }

    function toggleSelection(id) {
      const next = new Set(store.state.selection);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setState({ selection: Array.from(next) });
    }

    // ------------------------------------------------------------------
    // Operations.
    // ------------------------------------------------------------------

    function summarizeResults(results, okLabel, failLabel, detail) {
      const list = Array.isArray(results) ? results : [];
      const done = list.filter(function (item) { return item && item.ok; }).length;
      const failures = list.filter(function (item) { return item && !item.ok; });
      const suffix = detail || '';
      if (failures.length === 0) {
        toast(okLabel + ' ' + done + L(' 个会话', ' session(s)') + suffix);
        return;
      }
      const first = failures[0].error && failures[0].error.message ? failures[0].error.message : L('未知错误', 'unknown error');
      if (done === 0) {
        toast(failLabel + ': ' + first, 'error');
        return;
      }
      toast(okLabel + ' ' + done + L(' 个会话', ' session(s)') + suffix + L('，失败 ', ' / failed ') + failures.length + ': ' + first, 'warn');
    }

    // Match dsh-desktop-power-menu's refresh protocol after a destructive or
    // lifecycle-changing action: rebuild only the renderer with
    // window.location.reload(). The host, sessions and jobs survive, and the
    // remounted manager reads a fresh list immediately instead of retaining
    // stale in-flight renderer state. If the reload call throws, fall back to
    // a forced host-list refresh and tell the user to refresh manually.
    async function reloadRendererAfterMutation(failureMessage) {
      try {
        window.location.reload();
        return true;
      } catch (reloadError) {
        await refresh({ force: true }).catch(function () {});
        toast(failureMessage, 'warn');
        return false;
      }
    }

    async function moveSessions(ids, targetPath, targetWorkspaceId) {
      if (!ids.length) return;
      setState({ busy: { text: L('正在移动会话…', 'Moving sessions…') } });
      try {
        const body = { ids: ids, targetPath: targetPath };
        if (typeof targetWorkspaceId === 'string' && targetWorkspaceId.length > 0) body.targetWorkspaceId = targetWorkspaceId;
        const payload = await postJson('move', body);
        const results = Array.isArray(payload.results) ? payload.results : [];
        let contextsMoved = 0;
        for (const item of results) {
          if (!item || !item.ok || !item.value || typeof item.value.contextsMoved !== 'number') continue;
          if (isFinite(item.value.contextsMoved) && item.value.contextsMoved > 0) contextsMoved += item.value.contextsMoved;
        }
        const detail = contextsMoved > 0
          ? L('（连同 ' + contextsMoved + ' 个子智能体上下文）', ' (with ' + contextsMoved + ' subagent context(s))')
          : '';
        const movedSome = results.some(function (item) { return item && item.ok === true; });
        summarizeResults(results, L('已移动', 'Moved'), L('无法移动', 'Move failed'), detail);
        setState({ selection: [] });
        if (movedSome) {
          await reloadRendererAfterMutation(L('移动成功，但自动刷新页面失败；请手动刷新页面查看结果。', 'Move succeeded, but automatic page refresh failed; refresh the page manually to see the result.'));
        } else {
          await refresh().catch(function () {});
        }
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        setState({ busy: null });
      }
    }

    async function archiveSessions(ids, archived) {
      if (!ids.length) return;
      setState({ busy: { text: archived ? L('正在归档会话…', 'Archiving sessions…') : L('正在恢复会话…', 'Restoring sessions…') } });
      try {
        const payload = await postJson('archive', { ids: ids, archived: archived });
        summarizeResults(payload.results, archived ? L('已归档', 'Archived') : L('已恢复', 'Restored'), L('操作失败', 'Operation failed'));
        setState({ selection: [] });
        await refresh().catch(function () {});
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        setState({ busy: null });
      }
    }

    async function stopSessions(ids) {
      if (!ids.length) return false;
      const busyHint = L('无法在本进程释放该会话：它未挂载到本进程的实时 Agent/Session，但写入句柄仍被占用（可能由另一个 DSH 窗口或进程持有）。请先关闭占用它的其他窗口或进程后重试。',
        'Could not release the session in this process: it is not attached to a live Agent/Session here, but its write handle is still held (possibly by another DSH window or process). Close the other window or process holding it and try again.');
      setState({ busy: { text: L('正在停止或释放会话占用并等待写入句柄关闭…', 'Stopping or releasing the session and waiting for its write handle to close…') } });
      try {
        // The host refuses stop without explicit confirmation. Sending the
        // literal true here also guarantees no other UI path can stop silently.
        const payload = await postJson('stop', { ids: ids, confirm: true });
        const results = Array.isArray(payload && payload.results) ? payload.results : [];
        const successes = results.filter(function (item) { return item && item.ok; });
        const failures = results.filter(function (item) { return item && !item.ok; });
        const values = successes.map(function (item) { return item.value && typeof item.value === 'object' ? item.value : {}; });
        const unreleased = values.filter(function (value) { return value.released === false; });
        const alreadyInactive = values.filter(function (value) { return value.alreadyInactive === true; });
        const busyFailures = failures.filter(function (item) { return item && item.error && item.error.code === 'stop-busy'; });
        const firstFailure = failures.length > 0
          ? (failures[0].error && failures[0].error.message ? failures[0].error.message : L('未知错误', 'unknown error'))
          : '';
        if (successes.length === 0) {
          if (busyFailures.length > 0) {
            toast(L('释放会话占用失败', 'Release failed') + ': ' + busyHint, 'error');
          } else {
            toast(L('停止/释放失败', 'Stop/release failed') + ': ' + (firstFailure || L('未知错误', 'unknown error')), 'error');
          }
          return false;
        }
        let message;
        if (unreleased.length > 0) {
          message = L('会话占用已解除，但写入句柄未在等待时间内关闭；请稍等片刻再重试删除。', 'The session holder was released, but its write handle did not close before the timeout; wait a moment and retry deletion.');
        } else if (alreadyInactive.length === values.length) {
          message = L('会话当前未运行，也没有检测到本进程可释放的实时持有，无需释放。', 'The session is not running and no releasable live holder was found in this DSH process; nothing to release.');
        } else {
          message = L('已释放会话占用与写入句柄，现在可以正常删除。', 'The session holder was released and its write handle closed; it can now be deleted normally.');
        }
        if (failures.length > 0) {
          message += L('；另有 ', '; ') + failures.length + L(' 项失败：', ' failed: ') + (busyFailures.length > 0 ? busyHint : firstFailure);
        }
        toast(message, failures.length > 0 || unreleased.length > 0 ? 'warn' : 'info');
        await refresh().catch(function () {});
        return failures.length === 0 && unreleased.length === 0;
      } catch (error) {
        if (error && error.code === 'stop-busy') {
          toast(L('释放会话占用失败', 'Release failed') + ': ' + busyHint, 'error');
        } else {
          toast(L('停止/释放失败', 'Stop/release failed') + ': ' + errorText(error), 'error');
        }
        return false;
      } finally {
        setState({ busy: null });
      }
    }

    async function deleteSessions(ids, removeDrafts) {
      if (!ids.length) return;
      setState({ busy: { text: L('正在删除会话…', 'Deleting sessions…') } });
      try {
        const payload = await postJson('delete', { ids: ids });
        const results = Array.isArray(payload && payload.results) ? payload.results : [];
        const removedIds = new Set();
        const cascadedIds = new Set();
        const residualWarnings = [];
        let residualCount = 0;
        let done = 0;
        for (const item of results) {
          if (!item || !item.ok) continue;
          done += 1;
          removedIds.add(item.id);
          const value = item.value && typeof item.value === 'object' ? item.value : {};
          if (value.cascadedBy) cascadedIds.add(item.id);
          for (const goneId of Array.isArray(value.deletedIds) ? value.deletedIds : []) removedIds.add(goneId);
          for (const childId of Array.isArray(value.cascadedIds) ? value.cascadedIds : []) {
            removedIds.add(childId);
            cascadedIds.add(childId);
          }
          if (Array.isArray(value.residualIds)) residualCount += value.residualIds.length;
          if (Array.isArray(value.warnings)) {
            for (const warning of value.warnings) if (typeof warning === 'string' && warning.length > 0) residualWarnings.push(warning);
          }
        }
        if (removeDrafts) {
          for (const id of removedIds) {
            try { window.localStorage.removeItem(draftKey(id)); } catch { /* ignore */ }
          }
        }
        const failures = results.filter(function (item) { return item && !item.ok; });
        const firstFailure = failures.length > 0
          ? (failures[0].error && failures[0].error.message ? failures[0].error.message : L('未知错误', 'unknown error'))
          : '';
        const blockedByWriter = failures.filter(function (item) { return item && item.error && item.error.code === 'delete-busy'; });
        const writerHint = L('会话可能仍被写入句柄占用。如果它没有在运行，请先在该会话行或右键菜单选择“释放占用”或“释放会话占用（若被锁）…”并完成二次确认，再重试删除；若提示占用来自另一个 DSH 窗口或进程，请先关闭占用它的窗口或进程。',
          'The session may still be held by a write handle. If it is not running, use Release in its row or “Release session hold (if locked)…” in its context menu, complete the confirmation, then retry deletion; if another DSH window or process holds it, close that window or process first.');
        if (done === 0) {
          toast(L('删除失败', 'Delete failed') + ': ' + (firstFailure || L('未知错误', 'unknown error')) + (blockedByWriter.length > 0 ? ' ' + writerHint : ''), 'error');
        } else {
          let message = L('已删除 ', 'Deleted ') + removedIds.size + L(' 个会话', ' session(s)');
          if (cascadedIds.size > 0) message += L('（其中 ', ' (') + cascadedIds.size + L(' 个随父会话级联清理）', ' removed together with a parent session)');
          if (failures.length > 0) {
            message += L('；另有 ', '; ') + failures.length + L(' 项未能删除：', ' could not be deleted: ') + firstFailure
              + (blockedByWriter.length > 0 ? ' ' + writerHint : '');
          }
          if (residualCount > 0) {
            message += L('；但有 ' + residualCount + ' 个子智能体上下文未能清理', '; however ' + residualCount + ' subagent context(s) could not be removed')
              + (residualWarnings.length > 0 ? '：' + residualWarnings[0] : '')
              + L('。它们已成为孤儿子会话，刷新列表后可以手动删除。', '. They are now orphaned subagent sessions and can be deleted manually after the list refreshes.');
          }
          toast(message, failures.length > 0 || residualCount > 0 ? 'warn' : 'info');
        }
        setState({ selection: store.state.selection.filter(function (id) { return !removedIds.has(id); }) });
        await refresh().catch(function () {});
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        setState({ busy: null });
      }
    }

    function draftsFor(ids) {
      const out = {};
      for (const id of ids) {
        const raw = readDraftRaw(id);
        if (raw) out[id] = raw;
      }
      return out;
    }

    async function exportSessions(ids, format, includeDrafts) {
      if (!ids.length) return;
      setState({ busy: { text: L('正在打包会话…', 'Packing sessions…') } });
      try {
        const response = await fetch(API_BASE + 'export', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ids: ids,
            format: format === 'targz' ? 'targz' : 'zip',
            drafts: includeDrafts ? draftsFor(ids) : {},
          }),
        });
        if (!response.ok) {
          const payload = await readJsonResponse(response);
          throw apiError(response, payload);
        }
        const blob = await response.blob();
        const filename = filenameFromDisposition(response.headers.get('content-disposition')) || ('dsh-sessions.' + (format === 'targz' ? 'tar.gz' : 'zip'));
        downloadBlob(blob, filename);
        toast(L('已导出：', 'Exported: ') + filename);
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        setState({ busy: null });
      }
    }

    async function runImport(file, targetPath) {
      setState({ busy: { text: L('正在导入会话…', 'Importing sessions…') } });
      try {
        const response = await fetch(API_BASE + 'import?targetPath=' + encodeURIComponent(targetPath), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/octet-stream' },
          body: file,
        });
        const payload = await readJsonResponse(response);
        if (!response.ok || !payload || payload.ok === false) throw apiError(response, payload);
        let restoredDrafts = 0;
        let skippedDrafts = 0;
        for (const draft of payload.drafts || []) {
          if (!draft || !draft.sessionId || !draft.raw) continue;
          const existing = readDraftRaw(draft.sessionId);
          if (existing && draftTextOf(existing).trim()) { skippedDrafts += 1; continue; }
          try { window.localStorage.setItem(draftKey(draft.sessionId), draft.raw); restoredDrafts += 1; } catch { /* ignore */ }
        }
        const imported = Array.isArray(payload.sessions) ? payload.sessions.length : 0;
        const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
        let message = L('已导入 ', 'Imported ') + imported + L(' 个会话', ' session(s)');
        if (restoredDrafts > 0) message += L('，恢复 ', ' / restored ') + restoredDrafts + L(' 条草稿', ' draft(s)');
        if (skippedDrafts > 0) message += L('，跳过 ', ' / skipped ') + skippedDrafts + L(' 条已有内容的草稿', ' non-empty draft(s)');
        if (warnings.length > 0) message += L('；部分登记未生效（', '; some registration steps did not apply (') + warnings.length + L(' 项）：', '): ') + warnings[0];
        toast(message, warnings.length > 0 ? 'warn' : 'info');
        await refresh().catch(function () {});
      } catch (error) {
        toast(errorText(error), 'error');
      } finally {
        setState({ busy: null });
      }
    }

    async function mergeSessions(options) {
      setState({ busy: { text: L('正在合并会话…', 'Merging sessions…') } });
      try {
        const payload = await postJson('merge', options);
        const merged = payload && payload.session ? payload.session : {};
        const deletedCount = payload && Array.isArray(payload.deleted) ? payload.deleted.length : 0;
        const warnings = payload && Array.isArray(payload.warnings) ? payload.warnings : [];
        let message = L('已合并为新会话：', 'Merged into a new session: ') + (merged.title || merged.id || '')
          + '（' + (merged.eventCount || 0) + L(' 个事件', ' events')
          + L('，预设 ', ', preset ') + (merged.preset || '')
          + (deletedCount > 0 ? L('，已删除 ', ', deleted ') + deletedCount + L(' 个原会话', ' original session(s)') : '')
          + '）';
        if (warnings.length > 0) message += L('；部分原会话未能删除：', '; some original sessions could not be deleted: ') + warnings[0];
        toast(message, warnings.length > 0 ? 'warn' : 'info');
        setState({ selection: [] });
        await refresh().catch(function () {});
        return payload;
      } catch (error) {
        const raw = errorText(error);
        let friendly = raw;
        if (/time ranges overlap/i.test(raw)) {
          friendly = L('拒绝合并：参与合并的会话有效时间范围有重叠（已剔除各自末尾的失败轮与不继承的元事件）。每个会话里的时间不允许有任何重叠，调整顺序也无法解决；请移除时间重叠的会话。时间较新的会话请放在后面。',
            'Merge refused: the effective time ranges of the participating sessions overlap (trailing failed turns and non-inherited metadata were already excluded). Each session must occupy a disjoint time range; changing the order cannot fix that. Remove the overlapping sessions. Newer sessions belong later.') + ' — ' + raw;
        } else if (/newer sessions belong at the end|ordered from earlier to later/i.test(raw)) {
          friendly = L('拒绝合并：时间较新的会话必须放在后面。请按时间从早到晚排序（较早的在前，较新的在后）后再试。',
            'Merge refused: newer sessions belong at the end. Arrange the sessions from earlier to later and try again.') + ' — ' + raw;
        } else if (/no compatible initial system prompt/i.test(raw)) {
          friendly = L('所选 Agent 预设在这几个会话中找不到可保留的初始系统提示，请改选参与会话实际生效过的预设。',
            'The selected Agent preset has no initial system prompt recorded by the participating sessions; choose a preset those sessions actually ran.') + ' — ' + raw;
        }
        toast(friendly, 'error');
        return null;
      } finally {
        setState({ busy: null });
      }
    }

    async function runUndo(id, releaseHold) {
      setState({
        undoing: true,
        busy: {
          text: releaseHold === true
            ? L('正在解除占用并撤回会话到上一轮助手最终输出…', 'Releasing the hold and restoring the session to the previous assistant final answer…')
            : L('正在撤回会话到上一轮助手最终输出…', 'Restoring the session to the previous assistant final answer…'),
        },
      });
      try {
        const payload = await postJson('undo', { id: id, confirm: true, releaseHold: releaseHold === true });
        const plan = payload && payload.plan ? payload.plan : {};
        const target = plan.target || {};
        let message = (payload && payload.releasedHold
          ? L('已解除原占用并撤回，恢复到助手上一轮最终输出（第 ', 'Original hold released; undone and restored to the previous assistant final answer (turn ')
          : L('已撤回并恢复到助手上一轮最终输出（第 ', 'Undone: restored to the previous assistant final answer (turn '))
          + (target.turn != null ? target.turn : '—') + L(' 轮，保留 ', ', ') + (plan.keptEvents || 0) + L(' 个事件）', ' events kept)');
        const warnings = payload && Array.isArray(payload.warnings) ? payload.warnings : [];
        if (warnings.length > 0) message += L('；运行时更新提示：', '; runtime refresh warning: ') + warnings[0];
        toast(message, warnings.length > 0 ? 'warn' : 'info');
        await reloadRendererAfterMutation(L('撤回成功，但自动刷新页面失败；请手动刷新页面查看结果。', 'Undo succeeded, but automatic page refresh failed; refresh the page manually to see the result.'));
        return payload;
      } catch (error) {
        const raw = errorText(error);
        const code = error && error.code ? error.code : '';
        let friendly = raw;
        if (code === 'session-held') {
          friendly = L('该会话仍处于“占用中”，需要在撤回确认中一并解除占用，且当前未能完成释放；会话日志没有被改写。',
            'This session is still Held and could not be released during the undo confirmation; no session log was rewritten.');
        } else if (code === 'session-running') {
          friendly = L('会话正在运行，不能撤回；请先停止当前轮次。', 'The session is running and cannot be undone; stop the current turn first.');
        } else if (code === 'undo-unavailable') {
          friendly = L('没有可恢复的上一轮助手最终输出：需要最近一轮之前还存在一轮已完成、带有最终文字回答且没有工具调用的助手输出。',
            'There is no previous completed assistant final answer to restore: before the newest turn there must be a completed turn ending with a final assistant text answer without tool calls.');
        } else if (code === 'subagent-context') {
          friendly = L('只能撤回普通会话，不能单独撤回子智能体或侧聊上下文。', 'Undo applies only to ordinary sessions, not a subagent or side context.');
        }
        toast(friendly, 'error');
        return null;
      } finally {
        setState({ undoing: false, busy: null });
      }
    }

    async function revealSessionFile(id) {
      if (store.state.revealing) return null;
      setState({ revealing: id });
      try {
        const payload = await postJson('reveal', { id: id });
        const location = payload && payload.directory ? payload.directory : (payload && payload.file ? payload.file : '');
        toast(L('已在文件管理器中显示会话文件', 'Revealed the session file in the system file manager') + (location ? '：' + location : ''), 'info');
        return payload;
      } catch (error) {
        toast(L('无法打开文件所在位置：', 'Cannot open the file location: ') + errorText(error), 'error');
        return null;
      } finally {
        setState({ revealing: null });
      }
    }

    async function revealBackupArchive(id) {
      if (store.state.revealingBackup) return null;
      setState({ revealingBackup: id });
      try {
        const payload = await postJson('sync/reveal', { id: id });
        const location = payload && payload.directory ? payload.directory : (payload && payload.file ? payload.file : '');
        toast(L('已在文件管理器中显示备份归档文件', 'Revealed the backup archive in the system file manager') + (location ? '：' + location : ''), 'info');
        return payload;
      } catch (error) {
        toast(L('无法打开备份归档所在位置：', 'Cannot open the backup archive location: ') + errorText(error), 'error');
        return null;
      } finally {
        setState({ revealingBackup: null });
      }
    }

    function uiWorkspace() {
      try { return pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('uiWorkspace') : null; } catch { return null; }
    }

    function openSessionById(id) {
      const workspace = uiWorkspace();
      if (!workspace || typeof workspace.openSession !== 'function') {
        toast(L('界面尚未就绪，无法打开会话', 'The UI is not ready to open the session'), 'error');
        return;
      }
      Promise.resolve(workspace.openSession(id)).catch(function (error) { toast(errorText(error), 'error'); });
    }

    function startSessionWith(text) {
      const workspace = uiWorkspace();
      if (!workspace || typeof workspace.startSession !== 'function') {
        toast(L('界面尚未就绪，无法新建会话', 'The UI is not ready to start a session'), 'error');
        return;
      }
      Promise.resolve(workspace.startSession(undefined, { prompt: text, whenDraftExists: 'append' }))
        .catch(function (error) { toast(errorText(error), 'error'); });
    }

    function copyDraft(draft) {
      const done = function () { toast(L('已复制草稿', 'Draft copied')); };
      const failed = function () { toast(L('无法访问剪贴板', 'Cannot access the clipboard'), 'error'); };
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(draft.text).then(done, failed);
        } else {
          failed();
        }
      } catch { failed(); }
    }

    function removeDraft(draft) {
      try { window.localStorage.removeItem(draft.key); } catch { /* ignore */ }
      toast(L('已删除草稿', 'Draft deleted'));
    }

    // ------------------------------------------------------------------
    // Components.
    // ------------------------------------------------------------------

    function Btn(props) {
      // Call sites use Btn({...}, 'label'); keep both that and JSX-style
      // props.children working so no button silently loses its caption.
      const children = arguments.length > 1
        ? Array.prototype.slice.call(arguments, 1)
        : props.children;
      const className = ['dsme-btn', props.primary ? 'primary' : '', props.danger ? 'danger' : '', props.small ? 'small' : '', props.className || ''].filter(Boolean).join(' ');
      return h('button', {
        type: 'button',
        className: className,
        title: props.title,
        disabled: Boolean(props.disabled),
        onClick: props.onClick,
        'aria-label': props.ariaLabel,
      }, children);
    }

    function Badge(props) {
      const children = arguments.length > 1 ? Array.prototype.slice.call(arguments, 1) : props.children;
      return h('span', { className: 'dsme-badge' + (props.tone ? ' ' + props.tone : '') }, children);
    }

    function Spinner() { return h('span', { className: 'dsme-spinner', 'aria-hidden': 'true' }); }

    function Modal(props) {
      React.useEffect(function () {
        const onKey = function (event) {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeDialog();
          }
        };
        window.addEventListener('keydown', onKey, true);
        return function () { window.removeEventListener('keydown', onKey, true); };
      }, []);
      return h('div', {
        className: 'dsme-overlay',
        onMouseDown: function (event) { if (event.target === event.currentTarget) closeDialog(); },
      }, h('div', {
        className: 'dsme-modal' + (props.wide ? ' wide' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': props.title,
        onMouseDown: function (event) { event.stopPropagation(); },
      },
      h('div', { className: 'dsme-modal-head' }, props.title),
      h('div', { className: 'dsme-modal-body' }, props.children),
      props.footer ? h('div', { className: 'dsme-modal-foot' }, props.footer) : null));
    }

    function Icon(size) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': 'true',
        style: { display: 'block', flexShrink: 0 },
      },
      h('rect', { x: 5, y: 3.5, width: 26, height: 29, rx: 5, fill: '#eef5fb', stroke: '#247bbf', strokeWidth: 2.2 }),
      h('path', { d: 'M11 11.5h14', stroke: '#247bbf', strokeWidth: 2.4, strokeLinecap: 'round' }),
      h('path', { d: 'M11 18h11', stroke: '#8aa0b4', strokeWidth: 2.4, strokeLinecap: 'round' }),
      h('path', { d: 'M11 24.5h7', stroke: '#8aa0b4', strokeWidth: 2.4, strokeLinecap: 'round' }));
    }

    function SidebarIcon(props) {
      const size = Math.max(12, Number(props && props.size) || 16);
      return Icon(size);
    }

    // A failing tab must not take the whole harness renderer down with it.
    // The boundary is built lazily so the module still loads under lightweight
    // React stubs that only provide createElement/useState.
    let BoundaryClass = null;

    function boundaryClass() {
      if (BoundaryClass) return BoundaryClass;
      if (!React || typeof React.Component !== 'function') {
        BoundaryClass = function Passthrough(props) { return props ? props.children : null; };
        return BoundaryClass;
      }
      BoundaryClass = class SessionManagerBoundary extends React.Component {
        constructor(props) {
          super(props);
          this.state = { error: null };
        }

        static getDerivedStateFromError(error) { return { error: error }; }

        componentDidCatch(error) {
          try { console.warn('[session-manager] panel failed', error); } catch { /* console unavailable */ }
        }

        render() {
          if (!this.state.error) return this.props.children;
          const message = this.state.error && this.state.error.message ? this.state.error.message : String(this.state.error);
          return h('div', { className: 'dsme-page' },
            h('div', { className: 'dsme-shell' },
              h('div', { className: 'dsme-error' }, (this.props.label || L('会话管理器', 'Session manager')) + L('加载失败：', ' failed to load: ') + message),
              h('button', {
                type: 'button',
                className: 'dsme-btn',
                style: { alignSelf: 'flex-start' },
                onClick: () => this.setState({ error: null }),
              }, L('重试', 'Retry'))));
        }
      };
      return BoundaryClass;
    }

    function guarded(Component, label) {
      return function GuardedSlot(props) {
        const Boundary = boundaryClass();
        return h(Boundary, { label: label }, h(Component, props));
      };
    }

    function ManagerPage() {
      syncLocale();
      const state = useStore();
      React.useEffect(function () {
        if (!store.state.loaded && !store.state.loading) refresh().catch(function () {});
      }, []);

      const tabs = h('div', { className: 'dsme-tabs' },
        h('button', {
          type: 'button',
          className: 'dsme-tab' + (state.tab === 'sessions' ? ' active' : ''),
          onClick: function () { setState({ tab: 'sessions' }); },
        }, L('会话', 'Sessions'), ' (' + state.sessions.length + ')'),
        h('button', {
          type: 'button',
          className: 'dsme-tab' + (state.tab === 'drafts' ? ' active' : ''),
          onClick: function () { setState({ tab: 'drafts' }); },
        }, L('草稿救援', 'Draft rescue')),
        h('button', {
          type: 'button',
          className: 'dsme-tab' + (state.tab === 'sync' ? ' active' : ''),
          onClick: function () { setState({ tab: 'sync' }); },
        }, L('同步', 'Sync')));

      return h('div', { className: 'dsme-page' },
        h('div', { className: 'dsme-shell' },
          h('div', { className: 'dsme-head' },
            h('div', { className: 'dsme-brand' },
              Icon(26),
              h('div', null,
                h('div', { className: 'dsme-title' }, L('会话管理增强版', 'Session manager enhanced')),
                h('div', { className: 'dsme-sub' }, L('跨工作区移动、归档、删除、导出与导入会话，并同步到 Git 仓库或 OneDrive 文件夹', 'Move, archive, delete, export and import sessions across workspaces, and sync them to a Git repository or a OneDrive folder')))),
            h('div', { className: 'dsme-head-actions' },
              state.version ? h('span', { className: 'dsme-chip' }, 'v' + state.version) : null,
              Btn({
                onClick: function () { refresh().catch(function (error) { toast(errorText(error), 'error'); }); },
                disabled: state.loading,
              }, state.loading ? L('读取中…', 'Loading…') : L('刷新', 'Refresh')),
              Btn({
                primary: true,
                onClick: function () { openDialog({ kind: 'import' }); },
              }, L('导入会话', 'Import sessions')),
              Btn({
                onClick: function () { openDialog({ kind: 'cache' }); },
                disabled: state.cacheCleaning,
              }, state.cacheCleaning ? L('清理中…', 'Cleaning…') : L('清理会话缓存', 'Clean session cache')))),
          tabs,
          state.error ? h('div', { className: 'dsme-error' },
            L('读取会话失败：', 'Failed to read sessions: ') + state.error + ' ',
            Btn({ small: true, onClick: function () { refresh().catch(function () {}); } }, L('重试', 'Retry'))) : null,
          state.tab === 'drafts' ? h(DraftsTab, null) : state.tab === 'sync' ? h(SyncTab, null) : h(SessionsTab, null)));
    }

    function SessionsTab() {
      const state = useStore();
      const model = sessionSelectionModel(state);
      const sessions = model.sessions;
      const manageable = model.manageable;
      const selectedSet = model.selectedSet;
      const allSelected = model.allSelected;
      const someSelected = model.someSelected;
      const exportable = model.exportable;
      const subagentTotal = model.subagentTotal;
      const visibleSubagentCount = model.visibleSubagentCount;
      const hiddenSubagentCount = model.hiddenSubagentCount;
      const regularSelected = model.regularSelected;
      const subagentSelectedCount = model.subagentSelectedIds.length;
      const orphanSelectedCount = model.orphanSelectedIds.length;
      const coveredSelectedCount = model.coveredSelectedIds.length;
      const blockedSelectedCount = model.blockedSelectedIds.length;
      const deletableRoots = model.deletableRoots;
      const noneRegularSelected = regularSelected.length === 0;
      const noneDeletable = deletableRoots.length === 0;

      const selectAll = function (checked) {
        setState({ selection: selectAllIds(state, checked) });
      };

      let hintZh = '勾选会话后可以批量管理';
      let hintEn = 'Select sessions to manage them';
      const totalSelected = model.selectedIds.length;
      if (totalSelected > 0) {
        hintZh = '已选 ' + totalSelected + ' 个会话（普通 ' + regularSelected.length + '、子智能体 ' + subagentSelectedCount + '）';
        hintEn = 'Selected ' + totalSelected + ' session(s) (' + regularSelected.length + ' regular, ' + subagentSelectedCount + ' subagent)';
        if (orphanSelectedCount > 0) {
          hintZh += '；' + orphanSelectedCount + ' 个孤儿子会话可直接删除';
          hintEn += '; ' + orphanSelectedCount + ' orphan subagent context(s) can be deleted directly';
        }
        if (coveredSelectedCount > 0) {
          hintZh += '；' + coveredSelectedCount + ' 个子会话随所选父会话级联清理';
          hintEn += '; ' + coveredSelectedCount + ' subagent context(s) are removed together with a selected parent';
        }
        if (blockedSelectedCount > 0) {
          hintZh += '；' + blockedSelectedCount + ' 个子会话的父会话仍在，需同时选中其父会话后随父删除';
          hintEn += '; ' + blockedSelectedCount + ' subagent context(s) still belong to an existing parent, which must be selected too for a cascading delete';
        }
        if (subagentSelectedCount > 0) {
          hintZh += '。合并、移动与归档仅作用于普通会话';
          hintEn += '. Merge, move and archive apply to regular sessions only';
        }
      }
      const selectionHint = L(hintZh, hintEn);

      const toolbar = h('div', { className: 'dsme-toolbar' },
        h('input', {
          className: 'dsme-input search',
          type: 'search',
          placeholder: L('搜索标题、子智能体、归属父会话、ID 或路径', 'Search title, subagent, parent, id or path'),
          value: state.query,
          onChange: function (event) { setState({ query: event.target.value }); },
        }),
        h('label', {
          className: 'dsme-check',
          title: L('默认隐藏子智能体会话；勾选后显示并标明其归属', 'Subagent sessions are hidden by default; enable to show them and their owners'),
        },
        h('input', {
          type: 'checkbox',
          checked: state.showSubagentSessions === true,
          onChange: function (event) {
            const show = event.target.checked;
            if (show) {
              setState({ showSubagentSessions: true });
              return;
            }
            const subagentIds = new Set(state.sessions.filter(function (session) { return session.subagent === true; }).map(function (session) { return session.id; }));
            setState({
              showSubagentSessions: false,
              // Never leave hidden subagent rows in a pending export selection.
              selection: state.selection.filter(function (id) { return !subagentIds.has(id); }),
            });
          },
        }),
        L('显示子智能体会话', 'Show subagent sessions') + (subagentTotal > 0 ? ' (' + subagentTotal + ')' : '')),
        h('select', {
          className: 'dsme-select',
          value: state.workspaceId,
          onChange: function (event) { setState({ workspaceId: event.target.value }); },
        },
        h('option', { value: '' }, L('全部工作区', 'All workspaces')),
        state.workspaces.map(function (workspace) {
          return h('option', { key: workspace.id, value: workspace.id },
            (workspace.title || basename(workspace.path) || workspace.id) + (typeof workspace.sessionCount === 'number' ? ' (' + workspace.sessionCount + ')' : ''));
        }),
        h('option', { value: '__none__' }, L('未关联工作区', 'No workspace'))),
        h('label', { className: 'dsme-check' },
          h('input', {
            type: 'checkbox',
            checked: state.showArchived,
            onChange: function (event) { setState({ showArchived: event.target.checked }); },
          }),
          L('显示已归档', 'Show archived')),
        h('div', { className: 'dsme-spacer' }),
        Btn({
          small: true,
          disabled: manageable.length === 0 || allSelected,
          title: L('全选当前显示的所有空闲会话（包括已显示的子智能体会话）', 'Select all currently shown idle sessions, including shown subagent sessions'),
          onClick: function () { selectAll(true); },
        }, L('全选', 'Select all')),
        Btn({ small: true, disabled: state.selection.length === 0, onClick: function () { setState({ selection: [] }); } }, L('取消全选', 'Clear selection')),
        h('span', { className: 'dsme-hint' }, L('共 ', 'Total ') + sessions.length + L(' 个', ' ')
          + (state.showSubagentSessions === true
            ? (visibleSubagentCount > 0
              ? L('，含子智能体上下文 ', ', includes ') + visibleSubagentCount + L(' 个', ' subagent context(s)')
              : '')
            : (hiddenSubagentCount > 0
              ? L('，已隐藏子智能体会话 ', ', ') + hiddenSubagentCount + L(' 个', ' subagent session(s) hidden')
              : ''))));

      const actions = h('div', { className: 'dsme-actions' },
        h('span', { className: 'dsme-sel' }, selectionHint),
        h('div', { className: 'dsme-spacer' }),
        Btn({ disabled: noneRegularSelected, onClick: function () { openDialog({ kind: 'merge', ids: regularSelected.slice() }); } }, L('合并到', 'Merge into')),
        Btn({ disabled: noneRegularSelected, onClick: function () { openDialog({ kind: 'move', ids: regularSelected.slice() }); } }, L('移动', 'Move')),
        Btn({ disabled: noneRegularSelected, onClick: function () { archiveSessions(regularSelected.slice(), true); } }, L('归档', 'Archive')),
        Btn({ disabled: noneRegularSelected, onClick: function () { archiveSessions(regularSelected.slice(), false); } }, L('取消归档', 'Unarchive')),
        Btn({ disabled: exportable.length === 0, onClick: function () { openDialog({ kind: 'export', ids: exportable.slice() }); } }, L('导出', 'Export')),
        Btn({
          danger: true,
          disabled: noneDeletable,
          title: noneDeletable && blockedSelectedCount > 0
            ? L('选中的子智能体仍归属现有父会话：请同时选中其父会话，再删除父会话即可连同它们一起清理', 'The selected subagent contexts still belong to existing parent sessions: select their parent(s) too and delete the parent(s) to remove them together')
            : undefined,
          onClick: function () { openDialog({ kind: 'delete', ids: deletableRoots.slice() }); },
        }, L('删除', 'Delete')));

      const rows = sessions.map(function (session) {
        const selected = selectedSet.has(session.id);
        const ownership = sessionOwnership(session);
        const running = session.running === true;
        const undoable = canUndoSession(session);
        const stoppable = canStopSession(session);
        const canPreview = !running && session.archived === true;
        return h('div', {
          key: session.id,
          className: 'dsme-row body' + (selected ? ' selected' : ''),
          'data-session-kind': session.subagent === true ? 'subagent' : 'session',
          onDoubleClick: function (event) {
            // A double-click on the row is an explicit request to open it,
            // including when it starts on the checkbox. Interactive buttons
            // (Stop/Release/Open) keep their own click behavior.
            if (event.target.closest('button, a, select, label')) return;
            if (session.archived) {
              openDialog({ kind: 'preview', id: session.id, title: sessionTitle(session) });
              return;
            }
            if (!session.running) openSessionById(session.id);
          },
        },
        h('input', {
          type: 'checkbox',
          checked: selected,
          disabled: session.running,
          'aria-label': L('选择', 'Select') + ' ' + sessionTitle(session),
          onChange: function () { toggleSelection(session.id); },
        }),
        h('div', { className: 'dsme-name-column', title: sessionTitle(session) + (ownership ? '\n' + ownership : '') + (session.cwd ? '\n' + session.cwd : '') },
          h('div', { className: 'dsme-name' },
            h('span', { className: 'txt' }, sessionTitle(session)),
            running ? Badge({ tone: 'running' }, L('运行中', 'Running')) : (stoppable ? Badge({ tone: 'held' }, L('占用中', 'Held')) : null),
            session.subagent === true ? Badge({ tone: 'subagent' }, L('子智能体', 'Subagent')) : null,
            session.archived ? Badge({ tone: 'archived' }, L('已归档', 'Archived')) : null),
          session.subagent === true
            ? h('span', { className: 'dsme-owner', title: ownership }, ownership)
            : null),
        h('span', { className: 'dsme-muted', title: session.cwd || '' }, workspaceLabel(session)),
        h('span', { className: 'dsme-muted' }, formatBytes(session.sizeBytes)),
        h('span', { className: 'dsme-muted' }, formatDate(session.createdAt)),
        // Every row renders the same four slots, aligned and in this fixed
        // order: File location, Preview, Undo, Release (Stop while running).
        // The first slot replaces the former Open action: sessions are opened
        // from the native sidebar, while this manager reveals the log file.
        // Unavailable actions stay visible but disabled, never disappear.
        h('span', { className: 'dsme-running-actions' },
          Btn({
            small: true,
            className: 'dsme-file-location',
            disabled: state.revealing === session.id,
            title: L('打开文件所在位置（在系统文件管理器中显示会话日志）', 'Open file location (reveal the session log in the system file manager)'),
            ariaLabel: L('打开文件所在位置', 'Open file location'),
            onClick: function (event) {
              event.stopPropagation();
              if (state.revealing !== session.id) revealSessionFile(session.id);
            },
          }, L('文件位置', 'Location')),
          Btn({
            small: true,
            primary: true,
            disabled: !canPreview,
            title: canPreview
              ? L('只读预览此已归档会话（不取消归档、不修改日志）', 'Read this archived session in read-only preview (no unarchive, no log changes)')
              : L('只读预览仅用于未运行的已归档会话', 'Read-only Preview applies only to archived sessions that are not running'),
            onClick: function (event) { event.stopPropagation(); if (canPreview) openDialog({ kind: 'preview', id: session.id, title: sessionTitle(session) }); },
          }, L('预览', 'Preview')),
          Btn({
            small: true,
            danger: true,
            disabled: !undoable,
            title: undoable
              ? (stoppable && !running
                ? L('解除占用并撤回一轮，恢复到上一轮助手最终输出', 'Release the hold and undo one turn to the previous assistant final answer')
                : session.archived
                  ? L('撤回一轮，恢复到上一轮助手最终输出（已归档会话保持归档）', 'Undo one turn to the previous assistant final answer (archived state stays unchanged)')
                  : L('撤回一轮，恢复到上一轮助手最终输出', 'Undo one turn to the previous assistant final answer'))
              : L('没有可恢复的上一轮助手最终输出', 'No previous assistant final answer is available to restore'),
            onClick: function (event) { event.stopPropagation(); if (undoable) openDialog({ kind: 'undo', id: session.id }); },
          }, L('撤回', 'Undo')),
          Btn({
            small: true,
            danger: true,
            disabled: !stoppable,
            title: running
              ? (stoppable
                ? L('停止此运行中的会话（需二次确认；请先确保没有智能体或后台任务在运行）', 'Stop this running session (confirmation required; make sure no agent or background task is running)')
                : L('子智能体或侧聊不能单独停止', 'A subagent or side context cannot be stopped separately'))
              : (stoppable
                ? L('释放此被占用的会话（需二次确认；请先确保没有智能体或后台任务在运行）', 'Release this held session (confirmation required; make sure no agent or background task is running)')
                : L('此会话当前未被占用', 'This session is not held')),
            onClick: function (event) { event.stopPropagation(); if (stoppable) openDialog({ kind: 'stop', ids: [session.id] }); },
          }, running ? L('停止', 'Stop') : L('释放', 'Release'))));
      });

      const body = sessions.length === 0
        ? h('div', { className: 'dsme-empty' }, state.loading
          ? L('正在读取会话…', 'Loading sessions…')
          : state.sessions.length === 0
            ? L('还没有会话。', 'No sessions yet.')
            : state.showSubagentSessions !== true && hiddenSubagentCount > 0
              ? L('当前没有显示普通会话；有 ', 'No regular sessions shown; ') + hiddenSubagentCount
                + L(' 个匹配的子智能体会话被隐藏，勾选“显示子智能体会话”查看。', ' matching subagent session(s) are hidden. Enable “Show subagent sessions” to view them.')
              : L('没有匹配的会话。', 'No matching sessions.'))
        : rows;

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        toolbar,
        actions,
        h('div', { className: 'dsme-table' },
          h('div', { className: 'dsme-row head' },
            h('input', {
              type: 'checkbox',
              checked: allSelected,
              'aria-label': L('全选', 'Select all'),
              ref: function (element) { if (element) element.indeterminate = someSelected; },
              onChange: function (event) { selectAll(event.target.checked); },
            }),
            h('span', null, L('会话', 'Session')),
            h('span', null, L('工作区', 'Workspace')),
            h('span', null, L('大小', 'Size')),
            h('span', null, L('创建时间', 'Created')),
            h('span', null, L('会话操作', 'Session actions'))),
          body),
        h('div', { className: 'dsme-hint' },
          L('双击一行打开会话；会话行和工作区行的右键菜单提供相同操作。运行中的会话不能移动、归档或删除。普通运行中的会话可在行内或右键菜单手动停止；未运行但仍显示“占用中”的会话仍被本进程的实时 Agent/Session 与写入句柄占用，可在行内或右键菜单手动释放占用。两者都必须二次确认、确保没有智能体或后台任务在运行后才执行；删除本身不会自动停止或释放会话，若删除提示写入句柄被占用，请先对未运行的会话执行释放占用再重试。子智能体会话默认隐藏，勾选“显示子智能体会话”可查看它们及其归属父会话与工作区，避免大量上下文挤占普通会话视图；工具栏“全选”和表头复选框会涵盖当前显示的空闲子智能体会话。子智能体上下文没有独立标题（显示为“子智能体 · 标签”或 ID 后 8 位），随父会话一起备份还原；仍归属现有父会话的子上下文不能单独合并、移动、归档或删除，请连同父会话一起删除，父会话被永久删除时其全部子智能体上下文会一并清理。归属父会话已缺失的孤儿子会话可以直接勾选或从右键菜单删除，其下级上下文也会一并清理。',
            'Double-click a row to open the session; the row and workspace context menus offer the same actions. Running sessions cannot be moved, archived or deleted. An ordinary running session can be stopped manually from its row or context menu; a session that is not running but is shown as held is still kept live with a write handle by this DSH process and can be released from its row or context menu. Both require a second confirmation that warns you to make sure no agent or background task is running, and deleting a session never stops or releases it automatically: if deletion reports a held write handle, release a non-running session first and retry. Subagent sessions are hidden by default; enable “Show subagent sessions” to view them together with their owning parent session and workspace, so that many contexts do not crowd ordinary sessions. Select all and the header checkbox cover every currently shown idle subagent session. A subagent context has no title of its own (shown as “Subagent · label” or the last 8 id characters) and is backed up and restored together with its parent. A subagent context that still belongs to an existing parent cannot be merged, moved, archived or deleted on its own; delete it together with its parent. Permanently deleting a parent removes all of its subagent contexts. Orphaned subagent contexts whose parent is missing can be selected or deleted directly from the context menu, together with their own descendants.')));
    }

    function DraftsTab() {
      const state = useStore();
      const pair = React.useState(readDrafts);
      const drafts = pair[0];
      const setDrafts = pair[1];
      const byId = new Map();
      for (const session of state.sessions) byId.set(session.id, session);
      const reload = function () { setDrafts(readDrafts()); };

      return h('div', { className: 'dsme-drafts' },
        h('div', { className: 'dsme-toolbar' },
          h('span', { className: 'dsme-hint' },
            L('这些文本保存在浏览器 localStorage 中，包括无标题会话输入框里的内容。',
              'These texts live in browser localStorage, including composer drafts of untitled sessions.')),
          h('div', { className: 'dsme-spacer' }),
          Btn({ small: true, onClick: reload }, L('刷新', 'Refresh'))),
        drafts.length === 0
          ? h('div', { className: 'dsme-empty' }, L('没有发现草稿。', 'No drafts found.'))
          : drafts.map(function (draft) {
            const session = byId.get(draft.sessionId);
            const title = session ? sessionTitle(session) : L('会话已不存在', 'Session no longer exists');
            return h('div', { key: draft.key, className: 'dsme-draft' },
              h('div', { className: 'dsme-draft-text' }, draft.text.length > 420 ? draft.text.slice(0, 420) + '…' : draft.text),
              h('div', { className: 'dsme-draft-meta' },
                h('span', { className: 'dsme-badge' }, session ? L('会话', 'Session') : L('孤立草稿', 'Orphan')),
                h('span', { className: 'dsme-mono', title: title }, title),
                h('span', null, formatDate(draft.at)),
                h('span', null, draft.length + L(' 字符', ' chars')),
                h('div', { className: 'dsme-spacer' }),
                session ? Btn({ small: true, onClick: function () { openSessionById(draft.sessionId); } }, L('打开会话', 'Open')) : null,
                Btn({ small: true, onClick: function () { startSessionWith(draft.text); } }, L('恢复为新会话', 'Restore as new session')),
                Btn({ small: true, onClick: function () { copyDraft(draft); } }, L('复制', 'Copy')),
                Btn({ small: true, danger: true, onClick: function () { removeDraft(draft); reload(); } }, L('删除', 'Delete'))));
          }));
    }

    // ------------------------------------------------------------------
    // Dialogs.
    // ------------------------------------------------------------------
    // ------------------------------------------------------------------
    // Session sync tab.
    // ------------------------------------------------------------------

    function defaultSyncForm() {
      return {
        provider: 'git',
        localDir: '',
        remoteUrl: '',
        branch: 'main',
        authMode: 'credential',
        deleteMode: 'keep',
        autoBackup: true,
        autoRestore: true,
        scope: 'all',
        workspacePaths: [],
        includeAttachments: true,
        fallbackWorkspacePath: '',
        restoreDeleted: false,
        syncPreferences: true,
      };
    }

    function formFromConfig(config) {
      const form = defaultSyncForm();
      if (!config || typeof config !== 'object') return form;
      for (const key of Object.keys(form)) {
        if (!Object.prototype.hasOwnProperty.call(config, key)) continue;
        if (key === 'workspacePaths') form.workspacePaths = Array.isArray(config.workspacePaths) ? config.workspacePaths.slice() : [];
        else if (typeof form[key] === 'boolean') form[key] = config[key] === true;
        else if (typeof config[key] === 'string') form[key] = config[key];
      }
      return form;
    }

    function syncCountsText(counts) {
      const labels = {
        added: L('新增', 'added'),
        modified: L('修改', 'modified'),
        archived: L('归档变化', 'archive changes'),
        removed: L('删除', 'removed'),
        kept: L('保留', 'kept'),
        unchanged: L('未变化', 'unchanged'),
        skippedRunning: L('运行中跳过', 'running skipped'),
        imported: L('导入', 'imported'),
        updated: L('覆盖更新', 'updated'),
        otherDevices: L('保留其他设备备份', 'other devices\' backups kept'),
        untitledExcluded: L('排除无标题占位会话', 'untitled placeholder sessions excluded'),
        removedUntitled: L('清理仓库中无效无标题备份', 'invalid untitled backups removed'),
        subagentContexts: L('包含子智能体上下文', 'subagent contexts included'),
        subagentRestored: L('恢复子智能体上下文', 'subagent contexts restored'),
        skipped: L('跳过', 'skipped'),
        conflicts: L('冲突', 'conflicts'),
        failed: L('失败', 'failed'),
      };
      const parts = [];
      for (const [key, value] of Object.entries(counts || {})) {
        if (typeof value === 'number' && value !== 0) parts.push((labels[key] || key) + ' ' + value);
      }
      return parts.length > 0 ? parts.join(L('，', ', ')) : L('没有需要同步的变化', 'no changes to sync');
    }

    function orderModeText(orderBy) {
      return orderBy === 'manual' ? L('手动排序', 'manual order') : L('最近更新', 'recently updated');
    }

    function backupPreferencesText(preferences) {
      if (!preferences || preferences.enabled === false) return '';
      if (!preferences.synced) {
        return preferences.reason === 'no-local-snapshot'
          ? L('尚未取得浏览器视图，本次未备份排序与置顶', 'browser view was not available yet, so sort order and pins were not backed up')
          : '';
      }
      if (!preferences.changed) return L('无变化', 'unchanged');
      return L('已备份（', 'backed up (') + orderModeText(preferences.orderBy) + L('，置顶 ', ', pinned ') + (preferences.pinned || 0) + L(' 条）', ')');
    }

    function restorePreferencesText(preferences) {
      if (!preferences || preferences.enabled === false) return '';
      switch (preferences.action) {
        case 'apply': {
          const application = preferences.pinnedApplication;
          const forcedNote = preferences.forced ? L('；仓库快照已覆盖本机未备份的布局修改', '; repository snapshot replaced unbacked local layout changes') : '';
          if (!application) {
            return L('已还原为', 'restored to ') + orderModeText(preferences.orderBy) + L('（置顶 ', ' (pinned ') + (preferences.pinned || 0) + L(' 条）', ')') + forcedNote;
          }
          const failures = Array.isArray(application.failures) ? application.failures : [];
          const detail = failures.slice(0, 2).map(function (item) { return item.id + (item.message ? ' — ' + item.message : ''); }).join('；');
          if (application.applied !== true) {
            const reason = application.reason || application.error || detail || L('未知原因', 'unknown reason');
            if (application.partial === true) {
              return L('已还原为', 'restored to ') + orderModeText(preferences.orderBy)
                + L('，但仅应用了部分置顶（本机置顶 ', '; but only some pins were applied (pinned here: ') + (application.pinned || 0)
                + L(' 条；', '; ') + reason + '）' + forcedNote;
            }
            return L('已还原为', 'restored to ') + orderModeText(preferences.orderBy)
              + L('，但置顶未能应用到本机（', '; but pins could not be applied on this device (') + reason + '）' + forcedNote;
          }
          const actual = typeof application.pinned === 'number' ? application.pinned : (preferences.pinned || 0);
          let text = L('已还原为', 'restored to ') + orderModeText(preferences.orderBy) + L('（置顶 ', ' (pinned ') + actual + L(' 条）', ')');
          if (failures.length > 0) {
            text += L('；部分置顶未应用：', '; some pins were not applied: ') + (detail || String(failures.length));
          }
          return text + forcedNote;
        }
        case 'unchanged': {
          const application = preferences.pinnedApplication;
          if (application && (application.applied !== true || (Array.isArray(application.failures) && application.failures.length > 0))) {
            const failures = Array.isArray(application.failures) ? application.failures : [];
            const detail = failures.slice(0, 2).map(function (item) { return item.id + (item.message ? ' — ' + item.message : ''); }).join('；');
            const reason = application.reason || application.error || detail || L('未知原因', 'unknown reason');
            return L('排序记录无变化，但置顶仍未能应用到本机（', 'sort records were unchanged, but pins still could not be applied on this device (') + reason + '）';
          }
          return L('无变化', 'unchanged');
        }
        case 'none':
          return L('仓库中尚无排序与置顶快照', 'the repository has no sort/pin snapshot yet');
        case 'local-changed':
          return L('本机有尚未备份的修改，已保留本机排序与置顶；请先备份本机', 'this device has unbacked local changes; kept local sort order and pins (back up this device first)');
        case 'conflict':
          return L('本机与仓库均有修改，已保留本机排序与置顶；请确认后重新备份本机', 'both this device and the repository changed; kept local sort order and pins (review and back up this device again)');
        case 'invalid':
          return L('仓库中的排序与置顶快照无法读取，已忽略', 'the repository\'s sort/pin snapshot could not be read and was ignored');
        default:
          return '';
      }
    }

    // DSH 0.4 workspaces may own several directories; DSH 0.3 and older
    // snapshots expose only `path`. Keep one normalized directory list for
    // workspace target dialogs.
    function workspaceDirectoryPaths(workspace) {
      if (!workspace) return [];
      const seen = new Set();
      const out = [];
      const add = function (value) {
        if (typeof value !== 'string' || value.length === 0) return;
        const key = comparableFsPath(value);
        if (seen.has(key)) return;
        seen.add(key);
        out.push(value);
      };
      if (Array.isArray(workspace.directories)) for (const dir of workspace.directories) add(dir);
      if (typeof workspace.path === 'string') add(workspace.path);
      return out;
    }

    function workspaceName(workspace) {
      return workspace.title || basename(workspace.path) || workspace.id;
    }

    // Pick the initial/automatic merge destination by workspace identity.
    // The target session's workspaceId wins when it is registered; directory
    // matching is only a legacy fallback for sessions without that identity.
    function preferredMergeWorkspace(workspaceOptions, targetSession) {
      const options = Array.isArray(workspaceOptions) ? workspaceOptions : [];
      const wantedId = targetSession && typeof targetSession.workspaceId === 'string' ? targetSession.workspaceId : '';
      const wantedDirectory = targetSession && typeof targetSession.cwd === 'string' ? targetSession.cwd : '';
      let preferred = null;
      if (wantedId) preferred = options.find(function (workspace) { return workspace && workspace.id === wantedId; }) || null;
      if (!preferred && wantedDirectory) {
        preferred = options.find(function (workspace) {
          return workspaceDirectoryPaths(workspace).some(function (dir) { return comparableFsPath(dir) === comparableFsPath(wantedDirectory); });
        }) || null;
      }
      if (!preferred) preferred = options[0] || null;
      if (!preferred) return { workspace: null, workspaceId: '', directory: '' };
      const dirs = workspaceDirectoryPaths(preferred);
      const directory = wantedDirectory && dirs.some(function (dir) { return comparableFsPath(dir) === comparableFsPath(wantedDirectory); })
        ? wantedDirectory
        : (dirs[0] || '');
      return { workspace: preferred, workspaceId: preferred.id, directory: directory };
    }

    function mergeDestinationPayload(custom, selectedWorkspace, chosenPath) {
      const payload = { targetPath: chosenPath };
      if (!custom && selectedWorkspace && typeof selectedWorkspace.id === 'string' && selectedWorkspace.id.length > 0) {
        payload.targetWorkspaceId = selectedWorkspace.id;
      }
      return payload;
    }

    function syncProviderOf(form) {
      return form && form.provider === 'onedrive' ? 'onedrive' : 'git';
    }

    function oneDriveRootsOf(status) {
      const roots = status && status.oneDrive && Array.isArray(status.oneDrive.roots) ? status.oneDrive.roots : [];
      return roots.filter(function (item) { return typeof item === 'string' && item.length > 0; });
    }

    function oneDriveSuggestedDir(status) {
      return status && status.oneDrive && typeof status.oneDrive.suggestedDir === 'string' ? status.oneDrive.suggestedDir : '';
    }

    function pathForCompare(value) {
      return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    }

    function isInsideOneDriveFolder(dir, roots) {
      if (typeof dir !== 'string' || dir.trim().length === 0) return false;
      const candidate = pathForCompare(dir);
      for (const root of roots) {
        const base = pathForCompare(root);
        if (base && candidate.indexOf(base + '/') === 0) return true;
      }
      return false;
    }

    function isSamePath(a, b) {
      return pathForCompare(a) !== '' && pathForCompare(a) === pathForCompare(b);
    }

    function FolderGlyph() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 } },
        h('path', { d: 'M1.5 3.8a1 1 0 0 1 1-1h3.1l1.5 1.6h6.4a1 1 0 0 1 1 1v6.8a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }));
    }

    // Read-only OneDrive folder picker. It only lists paths returned by the
    // host route, which itself refuses anything outside a detected OneDrive root.
    function OneDriveFolderBrowser(props) {
      const data = props.data || {};
      const roots = Array.isArray(data.roots) ? data.roots : [];
      const folders = Array.isArray(data.folders) ? data.folders : [];
      const loading = Boolean(props.loading);
      const atRoot = Boolean(data.path) && isSamePath(data.path, data.root);
      React.useEffect(function () {
        const onKey = function (event) {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            props.onClose();
          }
        };
        window.addEventListener('keydown', onKey, true);
        return function () { window.removeEventListener('keydown', onKey, true); };
      }, [props.onClose]);
      const title = L('选择 OneDrive 仓库文件夹', 'Choose a OneDrive repository folder');
      let body;
      if (!props.data && loading) {
        body = h('div', { className: 'dsme-empty' }, L('正在读取 OneDrive 文件夹…', 'Reading OneDrive folders…'));
      } else if (roots.length === 0) {
        body = h('div', { className: 'dsme-empty' },
          L('未检测到 OneDrive 文件夹。请先安装并登录 OneDrive 客户端，或设置环境变量 DSH_SYNC_ONEDRIVE_ROOT 后重启 DSH。',
            'No OneDrive folder was detected. Install and sign in to the OneDrive client first, or set DSH_SYNC_ONEDRIVE_ROOT and restart DSH.'));
      } else {
        body = [
          roots.length > 1
            ? h('label', { key: 'roots', className: 'dsme-field' },
              h('span', { className: 'lbl' }, L('OneDrive 账户文件夹', 'OneDrive account folder')),
              h('select', {
                className: 'dsme-select',
                value: data.root || '',
                disabled: loading,
                onChange: function (event) { props.onOpen(event.target.value); },
              }, roots.map(function (root) {
                return h('option', { key: root, value: root }, root);
              })))
            : null,
          h('div', { key: 'path', className: 'dsme-field' },
            h('span', { className: 'lbl' }, L('当前文件夹', 'Current folder')),
            h('div', { className: 'dsme-path' }, data.path || '—')),
          h('div', { key: 'nav', className: 'dsme-inline' },
            Btn({ small: true, disabled: !data.parent || loading, onClick: function () { if (data.parent) props.onOpen(data.parent); } },
              L('↑ 上一级', '↑ Up one level')),
            loading ? h('span', { className: 'dsme-hint' }, L('正在读取…', 'Loading…')) : null),
          h('div', { key: 'list', className: 'dsme-folder-list' },
            folders.length === 0
              ? h('div', { className: 'dsme-list-empty' }, L('此文件夹内没有子文件夹', 'This folder has no subfolders'))
              : folders.map(function (folder) {
                return h('button', {
                  key: folder.path,
                  type: 'button',
                  className: 'dsme-folder',
                  title: folder.path,
                  disabled: loading,
                  onClick: function () { props.onOpen(folder.path); },
                }, FolderGlyph(), h('span', null, folder.name));
              })),
          h('div', { key: 'hint', className: 'dsme-hint' },
            atRoot
              ? L('进入一个子文件夹后即可选择；OneDrive 根目录本身不能作为仓库。', 'Open a subfolder to select it; the OneDrive root itself cannot be used as the repository.')
              : L('进入所需子文件夹后点“选择当前文件夹”。也可以在表单路径中填写尚不存在的子文件夹名称，首次备份时会自动创建。',
                'Open the folder you want, then choose “Use this folder”. You can also type a subfolder that does not exist yet in the path field; it is created on the first backup.')),
        ];
      }
      return h('div', {
        className: 'dsme-overlay',
        onMouseDown: function (event) { if (event.target === event.currentTarget) props.onClose(); },
      }, h('div', {
        className: 'dsme-modal',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        onMouseDown: function (event) { event.stopPropagation(); },
      },
      h('div', { className: 'dsme-modal-head' }, title),
      h('div', { className: 'dsme-modal-body' }, body),
      h('div', { className: 'dsme-modal-foot' },
        Btn({ onClick: props.onClose }, L('取消', 'Cancel')),
        Btn({ primary: true, disabled: !data.path || atRoot || loading, onClick: function () { if (data.path) props.onSelect(data.path); } },
          L('选择当前文件夹', 'Use this folder')))));
    }

    function SyncTab() {
      syncLocale();
      const state = useStore();
      const pairForm = React.useState(defaultSyncForm);
      const form = pairForm[0];
      const setForm = pairForm[1];
      const pairHydrated = React.useState(false);
      const hydrated = pairHydrated[0];
      const setHydrated = pairHydrated[1];
      const pairDirty = React.useState(false);
      const dirty = pairDirty[0];
      const setDirty = pairDirty[1];
      const pairToken = React.useState('');
      const token = pairToken[0];
      const setToken = pairToken[1];
      const pairTest = React.useState(null);
      const testResult = pairTest[0];
      const setTestResult = pairTest[1];
      const pairResult = React.useState(null);
      const lastResult = pairResult[0];
      const setLastResult = pairResult[1];
      const pairConfirm = React.useState(false);
      const confirmRestore = pairConfirm[0];
      const setConfirmRestore = pairConfirm[1];
      const pairPicker = React.useState(null);
      const picker = pairPicker[0];
      const setPicker = pairPicker[1];
      const pairReload = React.useState(false);
      const reloadRequired = pairReload[0];
      const setReloadRequired = pairReload[1];

      React.useEffect(function () {
        if (!store.state.sync && !store.state.syncLoading) refreshSync().catch(function () {});
      }, []);

      React.useEffect(function () {
        if (state.sync && !hydrated) {
          setForm(formFromConfig(state.sync.config));
          setHydrated(true);
        }
      }, [state.sync, hydrated]);

      const setField = function (key, value) {
        setForm(function (previous) { return Object.assign({}, previous, { [key]: value }); });
        setDirty(true);
      };

      const selectedPaths = new Set(form.workspacePaths);
      const toggleWorkspace = function (path, checked) {
        const next = new Set(form.workspacePaths);
        if (checked) next.add(path);
        else next.delete(path);
        setField('workspacePaths', Array.from(next));
      };

      const isOneDrive = syncProviderOf(form) === 'onedrive';
      const oneDriveRoots = oneDriveRootsOf(state.sync);
      const oneDriveSuggested = oneDriveSuggestedDir(state.sync);

      const switchProvider = function (nextProvider) {
        const next = nextProvider === 'onedrive' ? 'onedrive' : 'git';
        if (next === (isOneDrive ? 'onedrive' : 'git')) return;
        let nextDir = form.localDir;
        if (next === 'onedrive') {
          // Only carry over a path that is already a OneDrive subfolder;
          // otherwise suggest the default repository folder inside OneDrive.
          if (!isInsideOneDriveFolder(nextDir, oneDriveRoots)) nextDir = oneDriveSuggested;
        } else if (isInsideOneDriveFolder(nextDir, oneDriveRoots)) {
          nextDir = '';
        }
        const patch = { provider: next, localDir: nextDir };
        // Sessions backed up on the peer carry that machine's workspace path.
        // Pre-select a sensible local fallback so restoring on a machine with
        // different paths works out of the box; the user can still change it.
        if (next === 'onedrive' && !form.fallbackWorkspacePath && Array.isArray(state.workspaces) && state.workspaces.length > 0) {
          patch.fallbackWorkspacePath = state.workspaces[0].path;
        }
        setForm(Object.assign({}, form, patch));
        setDirty(true);
        setTestResult(null);
        setPicker(null);
        setConfirmRestore(false);
      };

      const loadFolders = async function (targetPath) {
        const typed = typeof targetPath === 'string' ? targetPath.trim() : '';
        setPicker(function (previous) {
          return { data: previous && previous.data ? previous.data : null, loading: true };
        });
        try {
          const payload = await postJson('sync/onedrive/folders', typed ? { path: typed } : {});
          setPicker({ data: payload, loading: false });
        } catch (error) {
          if (typed && error && error.code === 'onedrive-folder-missing') {
            // A path that does not exist yet cannot be browsed; open the
            // OneDrive root instead so the user can still pick a parent folder.
            try {
              const payload = await postJson('sync/onedrive/folders', {});
              setPicker({ data: payload, loading: false });
              toast(L('该文件夹尚不存在，已改为浏览 OneDrive 根目录。可以直接在路径中填写新文件夹名，首次备份时会自动创建。',
                'That folder does not exist yet, so the OneDrive root is shown instead. Type a new folder name in the path field; it is created on the first backup.'));
              return;
            } catch (fallbackError) {
              setPicker(null);
              toast(errorText(fallbackError), 'error');
              return;
            }
          }
          setPicker(null);
          toast(errorText(error), 'error');
        }
      };

      const openPicker = function () { loadFolders(form.localDir); };

      const normalizedForm = function () {
        return Object.assign({}, form, {
          provider: syncProviderOf(form),
          localDir: form.localDir.trim(),
          remoteUrl: form.remoteUrl.trim(),
          branch: form.branch.trim() || 'main',
          workspacePaths: form.workspacePaths.slice(),
          fallbackWorkspacePath: form.fallbackWorkspacePath ? String(form.fallbackWorkspacePath) : '',
        });
      };

      const reloadSaved = function () {
        setForm(formFromConfig(state.sync && state.sync.config));
        setToken('');
        setDirty(false);
        setTestResult(null);
        setConfirmRestore(false);
        setPicker(null);
        setReloadRequired(false);
      };

      const save = async function () {
        const config = normalizedForm();
        if (config.provider === 'onedrive') {
          if (!config.localDir) {
            toast(L('请选择 OneDrive 内的仓库文件夹', 'Choose a repository folder inside OneDrive'), 'error');
            return;
          }
          if (oneDriveRoots.length > 0 && !isInsideOneDriveFolder(config.localDir, oneDriveRoots)) {
            toast(L('仓库文件夹必须是 OneDrive 根目录下的专用子文件夹，不能是根目录本身或其他位置', 'The repository folder must be a dedicated subfolder inside the OneDrive root, not the root itself or another location'), 'error');
            return;
          }
        } else if (!config.localDir || !config.remoteUrl) {
          toast(L('请填写本地仓库目录和 GitHub 仓库地址', 'Enter the local repository directory and the GitHub repository URL'), 'error');
          return;
        }
        if (config.scope === 'workspaces' && config.workspacePaths.length === 0) {
          toast(L('同步范围为选定工作区时，至少选择一个工作区', 'Select at least one workspace for the workspaces scope'), 'error');
          return;
        }
        setState({ busy: { text: L('正在保存同步配置…', 'Saving sync settings…') } });
        try {
          const payload = await postJson('sync/save', { config: config, token: config.provider === 'git' && token.trim() ? token.trim() : undefined });
          setState({ sync: payload, syncError: null });
          setToken('');
          setDirty(false);
          setTestResult(null);
          toast(L('同步配置已保存', 'Sync settings saved'));
          if (preferencesMirror) {
            preferencesMirror.reset();
            preferencesMirror.sync(true).catch(function () {});
          }
        } catch (error) {
          toast(errorText(error), 'error');
        } finally {
          setState({ busy: null });
        }
      };

      const test = async function () {
        const config = normalizedForm();
        if (config.provider === 'onedrive') {
          if (!config.localDir) {
            toast(L('请先选择 OneDrive 内的仓库文件夹', 'Choose a repository folder inside OneDrive first'), 'error');
            return;
          }
          if (oneDriveRoots.length > 0 && !isInsideOneDriveFolder(config.localDir, oneDriveRoots)) {
            toast(L('仓库文件夹必须是 OneDrive 根目录下的专用子文件夹，不能是根目录本身或其他位置', 'The repository folder must be a dedicated subfolder inside the OneDrive root, not the root itself or another location'), 'error');
            return;
          }
        } else if (!config.localDir || !config.remoteUrl) {
          toast(L('请先填写本地仓库目录和 GitHub 仓库地址', 'Enter the local repository directory and the GitHub repository URL first'), 'error');
          return;
        }
        setState({ busy: { text: L('正在测试连接…', 'Testing the connection…') } });
        try {
          const payload = await postJson('sync/test', { config: config });
          const result = payload.result || {};
          setTestResult(result);
          if (result.provider === 'onedrive') {
            toast(result.exists
              ? L('OneDrive 文件夹可读写', 'The OneDrive folder is writable')
              : L('OneDrive 文件夹尚不存在，首次备份时会自动创建', 'The OneDrive folder does not exist yet and will be created on the first backup'));
          } else {
            toast(result.found
              ? L('连接成功，远端分支已存在', 'Connected; the remote branch exists')
              : L('连接成功，远端还没有该分支（首次备份会创建）', 'Connected; the branch does not exist yet and will be created on the first backup'));
          }
        } catch (error) {
          setTestResult({ ok: false, message: errorText(error) });
          toast(errorText(error), 'error');
        } finally {
          setState({ busy: null });
        }
      };

      const backup = async function () {
        setState({ busy: { text: L('正在扫描并备份会话…', 'Scanning and backing up sessions…') } });
        try {
          const view = readViewState();
          const result = await postJson('sync/backup', view ? { view: view } : {});
          setLastResult({ kind: 'backup', result: result });
          const prefText = backupPreferencesText(result.preferences);
          const message = L('备份完成：', 'Backup complete: ') + syncCountsText(result.counts)
            + (prefText ? L('；排序与置顶：', '; sort order & pins: ') + prefText : '');
          toast(message, result.ok ? 'info' : 'warn');
          await refreshSync().catch(function () {});
          await refresh().catch(function () {});
          if (preferencesMirror) {
            preferencesMirror.reset();
            preferencesMirror.sync(true).catch(function () {});
          }
        } catch (error) {
          toast(errorText(error), 'error');
        } finally {
          setState({ busy: null });
        }
      };

      const restore = async function () {
        setState({ busy: { text: L('正在下载并还原会话…', 'Downloading and restoring sessions…') } });
        setReloadRequired(false);
        try {
          const view = readViewState();
          // Manual restore is explicit: repository sort/pin layout wins over
          // unbacked local layout edits (sessions keep their own conflict rules).
          const result = await postJson('sync/restore', Object.assign({ forcePreferences: true }, view ? { view: view } : {}));
          setLastResult({ kind: 'restore', result: result });
          setConfirmRestore(false);
          await refreshSync().catch(function () {});
          await refresh().catch(function () {});
          let prefText = restorePreferencesText(result.preferences);
          let needsReload = false;
          let pinWarning = false;
          if (result.preferences && result.preferences.pinnedApplication) {
            const application = result.preferences.pinnedApplication;
            pinWarning = application.applied !== true || (Array.isArray(application.failures) && application.failures.length > 0);
          }
          if (result.preferences && result.preferences.action === 'apply' && result.preferences.snapshot) {
            const applied = applyRemoteViewPreferences(result.preferences.snapshot);
            needsReload = Boolean(applied.changed);
            await postJson('sync/preferences/ack', {}).catch(function () {});
            if (preferencesMirror) {
              preferencesMirror.reset();
              await preferencesMirror.sync(true, true).catch(function () {});
            }
            await refreshSync().catch(function () {});
            if (needsReload) prefText += L('；写入本机后需刷新界面生效', '; refresh the UI to apply the restored order');
          }
          setReloadRequired(needsReload);
          const message = L('还原完成：', 'Restore complete: ') + syncCountsText(result.counts)
            + (prefText ? L('；排序与置顶：', '; sort order & pins: ') + prefText : '');
          toast(message, result.ok && !pinWarning ? 'info' : 'warn');
        } catch (error) {
          toast(errorText(error), 'error');
        } finally {
          setState({ busy: null });
        }
      };

      const status = state.sync;
      const configured = Boolean(status && status.configured);
      const statusOneDrive = Boolean(configured && status.config && status.config.provider === 'onedrive');
      const pendingDeletions = status && status.state && Array.isArray(status.state.pendingDeletions)
        ? status.state.pendingDeletions
        : [];
      const pendingDeletionTotal = status && status.state ? Number(status.state.deleted) || 0 : 0;
      const pendingDeletionDetails = pendingDeletions.length > 0
        ? h('div', { className: 'dsme-pending-deletions' },
          h('div', { className: 'dsme-pending-title' },
            L('备份中存在但本地不存在的主会话（待确认）：', 'Main sessions in the backup but missing locally (pending): ') + pendingDeletions.length),
          h('div', { className: 'dsme-pending-scroll' },
            h('div', { className: 'dsme-pending-table' },
              h('div', { className: 'dsme-pending-row head' },
                h('span', null, L('会话名称', 'Session name')),
                h('span', null, L('所属工作区', 'Workspace')),
                h('span', null, L('工作区目录', 'Workspace folder')),
                h('span', null, L('上次修改时间', 'Last modified')),
                h('span', { className: 'action' }, L('操作', 'Action'))),
              pendingDeletions.map(function (item) {
                return h('div', { key: item.id, className: 'dsme-pending-row' },
                  h('div', { className: 'name' },
                    h('span', null, item.title || item.id),
                    item.archived === true ? h('span', { className: 'dsme-badge archived' }, L('已归档', 'Archived')) : null,
                    h('div', { className: 'dsme-mono' }, item.id)),
                  h('div', { className: 'workspace' }, item.workspaceTitle || '—'),
                  h('div', { className: 'dsme-path' }, item.workspacePath || '—'),
                  h('div', { className: 'when' }, formatTimestamp(item.updatedAt)),
                  h('div', { className: 'action' },
                    Btn({
                      small: true,
                      className: 'dsme-pending-reveal',
                      disabled: state.revealingBackup === item.id,
                      ariaLabel: L('打开文件所在位置', 'Open file location'),
                      title: L('打开备份归档文件所在位置（在系统文件管理器中显示归档 zip）', 'Open file location (reveal the backup archive zip in the system file manager)'),
                      onClick: function () {
                        if (store.state.revealingBackup !== item.id) revealBackupArchive(item.id);
                      },
                    }, L('打开文件所在位置', 'Open file location'))));
              }))),
          pendingDeletionTotal > pendingDeletions.length
            ? h('div', { className: 'dsme-hint' },
              L('待确认计数还包含子智能体上下文；此清单只显示主会话。',
                'The pending count also includes subagent contexts; this list shows main sessions only.'))
            : null)
        : null;
      const statusCommon = [
        h('span', { key: 'index' }, L('索引中的会话：', 'Sessions in index: '), h('b', null, status && status.index ? String(status.index.sessions) : '0')),
        h('span', { key: 'last-backup' }, L('上次备份：', 'Last backup: '), h('b', null, formatTimestamp(status && status.state && status.state.lastBackup))),
        h('span', { key: 'last-restore' }, L('上次还原：', 'Last restore: '), h('b', null, formatTimestamp(status && status.state && status.state.lastRestore))),
        h('span', { key: 'deleted' }, L('待确认的本地删除：', 'Pending local deletions: '), h('b', null, status && status.state ? String(status.state.deleted) : '0')),
        h('span', { key: 'preferences' }, L('排序与置顶同步：', 'Sort order & pins sync: '), h('b', null,
          status && status.config && status.config.syncPreferences === false
            ? L('关闭', 'off')
            : L('开启', 'on') + (status && status.preferences && status.preferences.mirrored ? '（' + orderModeText(status.preferences.orderBy) + '）' : ''))),
        h('span', { key: 'lock' }, L('同步锁：', 'Sync lock: '), h('b', null, status && status.locked ? L('使用中', 'busy') : L('空闲', 'idle'))),
      ];
      const statusCard = h('div', { className: 'dsme-card' },
        h('div', { className: 'dsme-inline' },
          h('div', { className: 'dsme-card-title' }, L('同步状态', 'Sync status')),
          h('div', { className: 'dsme-spacer' }),
          Btn({ small: true, onClick: function () { refreshSync().catch(function (error) { toast(errorText(error), 'error'); }); }, disabled: state.syncLoading },
            state.syncLoading ? L('读取中…', 'Loading…') : L('刷新状态', 'Refresh status'))),
        state.syncError ? h('div', { className: 'dsme-error' }, state.syncError) : null,
        !status
          ? h('div', { className: 'dsme-empty' }, L('正在读取同步状态…', 'Reading sync status…'))
          : !configured
            ? h('div', { className: 'dsme-hint' }, L('尚未配置会话同步。填写下方仓库信息并保存后即可备份或还原。', 'Session sync is not configured yet. Fill in the repository fields below and save to enable backup and restore.'))
            : statusOneDrive
              ? h('div', { className: 'dsme-status' },
                h('span', null, L('同步方式：', 'Sync method: '), h('b', null, 'OneDrive')),
                h('span', null, L('OneDrive 仓库文件夹：', 'OneDrive repository folder: '), h('b', null, status.repo && status.repo.localDir ? status.repo.localDir : '—')),
                h('span', null, L('OneDrive 根目录：', 'OneDrive root: '), h('b', null, status.oneDrive && status.oneDrive.currentRoot ? status.oneDrive.currentRoot : '—')),
                h('span', null, L('备份索引：', 'Backup index: '), h('b', null, status.repo && status.repo.initialized ? L('已就绪', 'ready') : L('尚无备份', 'no backup yet'))),
                ...statusCommon)
              : h('div', { className: 'dsme-status' },
                h('span', null, L('同步方式：', 'Sync method: '), h('b', null, L('Git 仓库', 'Git repository'))),
                h('span', null, L('本地仓库：', 'Local repository: '), h('b', null, status.repo && status.repo.localDir ? status.repo.localDir : '—')),
                h('span', null, L('分支：', 'Branch: '), h('b', null, status.config ? status.config.branch : '—')),
                h('span', null, L('Git 仓库：', 'Git repository: '), h('b', null, status.repo && status.repo.git ? L('已初始化', 'initialized') : L('未初始化', 'not initialized'))),
                ...statusCommon),
        pendingDeletionDetails,
        h('div', { className: 'dsme-hint' },
          statusOneDrive
            ? L('同一时间只允许一个备份或还原任务。备份直接写入 OneDrive 文件夹内的 dsh-sync/index.json 索引与各会话 zip，每个会话单独打包；OneDrive 客户端负责上传并同步到其他设备，内容未变化时不会重写。',
              'Only one backup or restore may run at a time. Backups write directly into the OneDrive folder: dsh-sync/index.json plus one zip per session. The OneDrive client uploads them and delivers them to your other devices; unchanged content is never rewritten.')
            : L('同一时间只允许一个备份或还原任务。仓库中的索引位于 .dsh-sync/index.json，每个会话单独打包，内容未变化时不会重写或上传。',
              'Only one backup or restore may run at a time. The repository index lives at .dsh-sync/index.json; each session is packaged separately and unchanged content is never rewritten or uploaded.')));

      const tokenField = form.authMode === 'token'
        ? h('div', { className: 'dsme-field full' },
          h('span', { className: 'lbl' }, L('访问令牌（PAT）', 'Access token (PAT)')),
          h('input', {
            className: 'dsme-input',
            type: 'password',
            autoComplete: 'off',
            value: token,
            placeholder: L('留空则沿用 Windows 凭据中已保存的令牌', 'Leave empty to reuse the token saved in Windows Credentials'),
            onChange: function (event) { setToken(event.target.value); },
          }),
          h('span', { className: 'dsme-hint' }, L('令牌通过 git credential approve 写入 Windows 凭据管理器，不会保存到配置文件，也不会回传到页面。',
            'The token is stored through git credential approve in Windows Credential Manager; it is never written to the config file or sent back to the page.')))
        : null;

      const scopeList = form.scope === 'workspaces'
        ? (state.workspaces.length === 0
          ? h('div', { className: 'dsme-hint' }, L('没有可选工作区。', 'No workspaces available.'))
          : h('div', { className: 'dsme-workspaces' }, state.workspaces.map(function (workspace) {
            return h('label', { className: 'dsme-check', key: workspace.id },
              h('input', {
                type: 'checkbox',
                checked: selectedPaths.has(workspace.path),
                onChange: function (event) { toggleWorkspace(workspace.path, event.target.checked); },
              }),
              workspaceName(workspace));
          })))
        : null;

      const resultPreferenceText = lastResult
        ? (lastResult.kind === 'backup' ? backupPreferencesText(lastResult.result.preferences) : restorePreferencesText(lastResult.result.preferences))
        : '';
      const resultCard = lastResult
        ? h('div', { className: 'dsme-result' },
          (lastResult.kind === 'backup' ? L('上次备份：', 'Last backup: ') : L('上次还原：', 'Last restore: ')) + syncCountsText(lastResult.result.counts),
          resultPreferenceText ? '\n' + L('排序与置顶：', 'Sort order & pins: ') + resultPreferenceText : '',
          lastResult.result.errors && lastResult.result.errors.length > 0
            ? '\n' + lastResult.result.errors.slice(0, 5).map(function (item) { return (item.id || '') + ': ' + (item.message || ''); }).join('\n')
            : '',
          lastResult.result.conflicts && lastResult.result.conflicts.length > 0
            ? '\n' + L('冲突（本地已修改，保留本地）：', 'Conflicts (local changes kept): ') + lastResult.result.conflicts.slice(0, 5).map(function (item) { return item.id + ' — ' + item.message; }).join('；')
            : '',
          lastResult.result.failed && lastResult.result.failed.length > 0
            ? '\n' + L('失败：', 'Failed: ') + lastResult.result.failed.slice(0, 5).map(function (item) { return item.id + ' — ' + item.message; }).join('；')
            : '')
        : null;

      const oneDriveDetectedText = oneDriveRoots.length > 0
        ? L('检测到的 OneDrive 文件夹：', 'Detected OneDrive folder: ') + oneDriveRoots.join('；')
        : L('未检测到 OneDrive 文件夹。请先安装并登录 OneDrive 客户端，或设置环境变量 DSH_SYNC_ONEDRIVE_ROOT 后重启 DSH。',
          'No OneDrive folder was detected. Install and sign in to the OneDrive client first, or set DSH_SYNC_ONEDRIVE_ROOT and restart DSH.');
      const oneDriveCard = h('div', { className: 'dsme-card' },
        h('div', { className: 'dsme-card-title' }, L('OneDrive 仓库文件夹', 'OneDrive repository folder')),
        h('div', { className: 'dsme-field' },
          h('span', { className: 'lbl' }, L('文件夹路径（必须位于 OneDrive 内）', 'Folder path (must be inside OneDrive)')),
          h('div', { className: 'dsme-inline' },
            h('input', {
              className: 'dsme-input dsme-grow',
              value: form.localDir,
              placeholder: oneDriveSuggested || 'D:\\OneDrive\\DSH-Session-Sync',
              'aria-label': L('OneDrive 仓库文件夹路径', 'OneDrive repository folder path'),
              onChange: function (event) { setField('localDir', event.target.value); setTestResult(null); },
            }),
            Btn({ onClick: openPicker }, L('浏览 OneDrive 文件夹…', 'Browse OneDrive folders…')))),
        h('div', { className: 'dsme-hint' }, oneDriveDetectedText),
        h('div', { className: 'dsme-hint' },
          L('请选择 OneDrive 根目录下的专用子文件夹（不能直接使用根目录）；文件夹尚不存在时，首次备份会自动创建。OneDrive 客户端负责上传和下载，无需 Git、远端地址或令牌。',
            'Choose a dedicated subfolder inside your OneDrive root (the root itself is not allowed). The folder is created by the first backup if needed. The OneDrive client uploads and downloads the files; no Git, remote URL or token is required.')),
        h('div', { className: 'dsme-hint' },
          L('跨设备：A 机备份 → 等待 OneDrive 显示已同步 → B 机选择同一个 OneDrive 文件夹并点“立即还原”。如果备份里的工作区路径在还原设备上不存在，会还原到下方“缺失工作区时回退到”所选的本机工作区（选择 OneDrive 时已默认填入第一个本机工作区，可按需更改）。',
            'Across devices: back up on A → wait until OneDrive reports it is up to date → choose the same OneDrive folder on B and click “Restore now”. If a session’s workspace path does not exist on the restoring device, it is restored into the local workspace chosen under “Fallback for missing workspaces” below (the first local workspace is preselected when you switch to OneDrive and can be changed).')));

      const testText = testResult
        ? testResult.ok
          ? (testResult.provider === 'onedrive'
            ? L('OneDrive 文件夹可用：', 'OneDrive folder ready: ') + (testResult.localDir || '') + ' — ' + (testResult.exists
              ? (testResult.initialized
                ? L('文件夹可读写，索引中有 ', 'the folder is writable and the index holds ') + (testResult.remoteSessions || 0) + L(' 个会话（更新于 ', ' session(s) (updated ') + formatTimestamp(testResult.updatedAt) + L('）。', ').')
                : L('文件夹可读写，但还没有备份索引。请在持有会话的设备上备份并等待 OneDrive 同步完成，或在本机立即备份。', 'the folder is writable but has no backup index yet. Back up on the device that holds the sessions and wait for OneDrive to finish syncing, or back up here.'))
              : L('文件夹尚不存在，首次备份时会自动创建。', 'the folder does not exist yet and will be created on the first backup.'))
            : L('连接成功：', 'Connected: ') + (testResult.remoteUrl || '') + ' (' + (testResult.found ? L('分支已存在', 'branch exists') : L('分支尚未创建', 'branch not created')) + ')')
          : L('连接失败：', 'Connection failed: ') + (testResult.message || '')
        : null;

      return h('div', { className: 'dsme-sync' },
        h('div', { className: 'dsme-card' },
          h('div', { className: 'dsme-card-title' }, L('同步方式', 'Sync method')),
          h('div', { className: 'dsme-inline', role: 'radiogroup', 'aria-label': L('同步方式', 'Sync method') },
            h('label', { className: 'dsme-check' },
              h('input', {
                type: 'radio',
                name: 'dsme-sync-provider',
                checked: !isOneDrive,
                onChange: function () { switchProvider('git'); },
              }),
              L('Git 仓库（GitHub 或其他 Git 远端）', 'Git repository (GitHub or any Git remote)')),
            h('label', { className: 'dsme-check' },
              h('input', {
                type: 'radio',
                name: 'dsme-sync-provider',
                checked: isOneDrive,
                onChange: function () { switchProvider('onedrive'); },
              }),
              'OneDrive')),
          h('div', { className: 'dsme-hint' },
            isOneDrive
              ? L('会话备份经由 OneDrive 客户端在设备之间传递：在 A/B 机各自选择其 OneDrive 内同一个仓库文件夹。', 'Session backups travel between devices through the OneDrive client: on each device, choose the same folder inside its own OneDrive.')
              : L('通过 Git 提交并推送到 GitHub 或其他 Git 远端；需要本机安装 git 并配置凭据。', 'Sync commits and pushes to GitHub or another Git remote; git and credentials are configured locally.'))),

        isOneDrive ? oneDriveCard : h('div', { className: 'dsme-card' },
          h('div', { className: 'dsme-card-title' }, L('GitHub 仓库', 'GitHub repository')),
          h('div', { className: 'dsme-grid' },
            h('label', { className: 'dsme-field full' },
              h('span', { className: 'lbl' }, L('本地仓库目录（绝对路径，专用工作树）', 'Local repository directory (absolute path, dedicated worktree)')),
              h('input', {
                className: 'dsme-input',
                value: form.localDir,
                placeholder: 'D:\\DSH\\session-sync',
                onChange: function (event) { setField('localDir', event.target.value); },
              })),
            h('label', { className: 'dsme-field full' },
              h('span', { className: 'lbl' }, L('GitHub 仓库地址', 'GitHub repository URL')),
              h('input', {
                className: 'dsme-input',
                value: form.remoteUrl,
                placeholder: 'https://github.com/you/dsh-session-sync.git',
                onChange: function (event) { setField('remoteUrl', event.target.value); },
              })),
            h('label', { className: 'dsme-field' },
              h('span', { className: 'lbl' }, L('分支', 'Branch')),
              h('input', {
                className: 'dsme-input',
                value: form.branch,
                placeholder: 'main',
                onChange: function (event) { setField('branch', event.target.value); },
              })),
            h('label', { className: 'dsme-field' },
              h('span', { className: 'lbl' }, L('连接方式', 'Authentication')),
              h('select', {
                className: 'dsme-select',
                value: form.authMode,
                onChange: function (event) { setField('authMode', event.target.value); },
              },
              h('option', { value: 'credential' }, L('Windows 凭据（Git Credential Manager）', 'Windows Credentials (Git Credential Manager)')),
              h('option', { value: 'gh' }, 'GitHub CLI (gh)'),
              h('option', { value: 'token' }, L('HTTPS 访问令牌（PAT）', 'HTTPS access token (PAT)')))),
            tokenField),
          h('div', { className: 'dsme-hint' },
            L('本地目录可以还不存在，首次备份时自动创建并 git init；它必须是独立仓库根目录，不能是已有仓库的子目录。',
              'The local directory may not exist yet; it is created and initialized on the first backup. It must be its own repository root, not a subdirectory of another repository.'))),

        h('div', { className: 'dsme-card' },
          h('div', { className: 'dsme-card-title' }, L('同步范围与方式', 'Scope and behaviour')),
          h('div', { className: 'dsme-grid' },
            h('label', { className: 'dsme-field' },
              h('span', { className: 'lbl' }, L('本地已删除的会话', 'Locally deleted sessions')),
              h('select', {
                className: 'dsme-select',
                value: form.deleteMode,
                onChange: function (event) { setField('deleteMode', event.target.value); },
              },
              h('option', { value: 'keep' }, L('保留仓库中的同一会话', 'Keep the same session in the repository')),
              h('option', { value: 'delete' }, L('同步删除仓库中的同一会话', 'Delete the same session from the repository')))),
            h('label', { className: 'dsme-field' },
              h('span', { className: 'lbl' }, L('缺失工作区时回退到', 'Fallback for missing workspaces')),
              h('select', {
                className: 'dsme-select',
                value: form.fallbackWorkspacePath,
                onChange: function (event) { setField('fallbackWorkspacePath', event.target.value); },
              },
              h('option', { value: '' }, L('不设置（跳过并记为失败）', 'Not set (skip and report a failure)')),
              state.workspaces.map(function (workspace) {
                return h('option', { key: workspace.id, value: workspace.path }, workspaceName(workspace) + ' — ' + workspace.path);
              }))),
            h('div', { className: 'dsme-field full' },
              h('span', { className: 'lbl' }, L('同步范围', 'Scope')),
              h('div', { className: 'dsme-inline' },
                h('label', { className: 'dsme-check' },
                  h('input', {
                    type: 'radio',
                    name: 'dsme-sync-scope',
                    checked: form.scope === 'all',
                    onChange: function () { setField('scope', 'all'); },
                  }),
                  L('全部工作区', 'All workspaces')),
                h('label', { className: 'dsme-check' },
                  h('input', {
                    type: 'radio',
                    name: 'dsme-sync-scope',
                    checked: form.scope === 'workspaces',
                    onChange: function () { setField('scope', 'workspaces'); },
                  }),
                  L('仅选定工作区', 'Selected workspaces'))),
              scopeList),
            h('div', { className: 'dsme-field full' },
              h('div', { className: 'dsme-inline' },
                h('label', { className: 'dsme-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: form.includeAttachments,
                    onChange: function (event) { setField('includeAttachments', event.target.checked); },
                  }),
                  L('包含附件', 'Include attachments')),
                h('label', { className: 'dsme-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: form.restoreDeleted,
                    onChange: function (event) { setField('restoreDeleted', event.target.checked); },
                  }),
                  L('还原时恢复本地已删除的会话', 'Restore sessions deleted locally')),
                h('label', { className: 'dsme-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: form.syncPreferences !== false,
                    onChange: function (event) { setField('syncPreferences', event.target.checked); },
                  }),
                  L('同步置顶顺序、手动排序与排序模式', 'Sync pinned order, manual order and sort mode'))))),
          h('div', { className: 'dsme-hint' },
            L('会话名称随日志一起同步；勾选后还会同步置顶顺序、手动排序与“最近更新 / 手动排序”模式。还原会用仓库快照覆盖未修改的本机布局；本机与仓库都改过布局时保留本机并提示冲突。手动排序写入本机浏览器后需刷新界面生效。',
              'Titles travel inside the session log. When checked, pinned order, manual order and the Recently updated / Manual order mode are synced too. Restore applies the repository snapshot over an untouched local layout; if both devices changed it, local is kept and a conflict is reported. Manual order is written to this browser and needs a UI refresh to show.'))),

        h('div', { className: 'dsme-card' },
          h('div', { className: 'dsme-card-title' }, L('自动同步', 'Automatic sync')),
          h('div', { className: 'dsme-inline' },
            h('label', { className: 'dsme-check' },
              h('input', {
                type: 'checkbox',
                checked: form.autoBackup,
                onChange: function (event) { setField('autoBackup', event.target.checked); },
              }),
              L('DSH 关闭时在后台执行备份', 'Back up in the background when DSH closes')),
            h('label', { className: 'dsme-check' },
              h('input', {
                type: 'checkbox',
                checked: form.autoRestore,
                onChange: function (event) { setField('autoRestore', event.target.checked); },
              }),
              L('DSH 启动后自动还原', 'Restore automatically after DSH starts'))),
          h('div', { className: 'dsme-hint' },
            L('关闭备份由独立的 node 子进程执行，不阻塞 DSH 退出；启动还原在宿主内执行，因此可以把会话写回正确的工作区。',
              'Shutdown backup runs in a separate node process so it never blocks DSH shutdown; startup restore runs inside the host so it can write sessions into the correct workspaces.'))),

        h('div', { className: 'dsme-inline' },
          Btn({ primary: true, onClick: save }, L('保存配置', 'Save settings')),
          Btn({ onClick: reloadSaved, disabled: !dirty }, L('放弃修改', 'Discard changes')),
          Btn({ onClick: test }, L('测试连接', 'Test connection')),
          h('div', { className: 'dsme-spacer' }),
          Btn({ disabled: !configured, onClick: backup }, L('立即备份', 'Back up now')),
          confirmRestore
            ? [
              Btn({ key: 'cancel', small: true, onClick: function () { setConfirmRestore(false); } }, L('取消', 'Cancel')),
              Btn({ key: 'ok', danger: true, small: true, onClick: restore }, L('确认还原（覆盖本地未修改会话）', 'Confirm restore (overwrite unmodified local sessions)')),
            ]
            : Btn({ disabled: !configured, onClick: function () { setConfirmRestore(true); } }, L('立即还原', 'Restore now'))),
        confirmRestore
          ? h('div', { className: 'dsme-hint' }, L('会话内容仍按冲突保护处理：还原不会覆盖自上次同步后修改过的本地会话，那些会话会被列为冲突并保留本地版本。但排序模式、手动排序与置顶会以仓库快照为准，本机尚未备份的布局修改会被覆盖；如需保留本机布局，请先取消并备份本机。',
            'Session content keeps its conflict protection: restore never overwrites a local session modified since the last sync; those are reported as conflicts and the local copy is kept. Sort mode, manual order and pins, however, follow the repository snapshot, replacing local layout edits that were not backed up; cancel and back up this device first if you want to keep the local layout.'))
          : null,
        reloadRequired
          ? h('div', { className: 'dsme-result dsme-inline' },
            h('span', null, L('排序与置顶已写入本机，刷新界面后生效。', 'Sort order and pins were restored on this device. Refresh the UI to apply them.')),
            Btn({
              small: true,
              onClick: function () {
                try { if (window.location && typeof window.location.reload === 'function') window.location.reload(); } catch { /* ignore */ }
              },
            }, L('刷新界面', 'Refresh UI')))
          : null,
        testText ? h('div', { className: 'dsme-result' }, testText) : null,
        resultCard,
        statusCard,
        h('div', { className: 'dsme-hint' },
          L('备份会扫描新增、已修改、已归档以及本地已删除的会话；内容没有变化的会话不会重新打包或上传。归档属于属性变化，会同步更新。',
            'Backup scans added, modified, archived and locally deleted sessions; unchanged sessions are never repacked or uploaded. Archive flags are attributes and are synchronized when they change.')),
        picker
          ? h(OneDriveFolderBrowser, {
            data: picker.data,
            loading: Boolean(picker.loading),
            onOpen: function (path) { if (!picker.loading) loadFolders(path); },
            onSelect: function (path) { setField('localDir', path); setTestResult(null); setPicker(null); },
            onClose: function () { setPicker(null); },
          })
          : null);
    }


    function MergeDialog(props) {
      const state = useStore();
      const ids = Array.isArray(props.ids) ? props.ids.slice() : [];
      const pairOptions = React.useState(null);
      const options = pairOptions[0];
      const setOptions = pairOptions[1];
      const pairOptionsError = React.useState(null);
      const optionsError = pairOptionsError[0];
      const setOptionsError = pairOptionsError[1];
      const pairTargetId = React.useState('');
      const targetId = pairTargetId[0];
      const setTargetId = pairTargetId[1];
      const pairOrder = React.useState([]);
      const order = pairOrder[0];
      const setOrder = pairOrder[1];
      const pairPreset = React.useState('');
      const preset = pairPreset[0];
      const setPreset = pairPreset[1];
      const pairPresetAuto = React.useState(true);
      const presetAuto = pairPresetAuto[0];
      const setPresetAuto = pairPresetAuto[1];
      const pairKeep = React.useState(true);
      const keepOriginals = pairKeep[0];
      const setKeepOriginals = pairKeep[1];
      const pairMergeWorkspace = React.useState('');
      const mergeWorkspaceId = pairMergeWorkspace[0];
      const setMergeWorkspaceId = pairMergeWorkspace[1];
      const pairMergeDirectory = React.useState('');
      const mergeDirectory = pairMergeDirectory[0];
      const setMergeDirectory = pairMergeDirectory[1];
      const pairPathAuto = React.useState(true);
      const pathAuto = pairPathAuto[0];
      const setPathAuto = pairPathAuto[1];
      const pairCustom = React.useState(false);
      const custom = pairCustom[0];
      const setCustom = pairCustom[1];
      const pairCustomPath = React.useState('');
      const customPath = pairCustomPath[0];
      const setCustomPath = pairCustomPath[1];

      React.useEffect(function () {
        if (!store.state.loaded && !store.state.loading) refresh().catch(function () {});
      }, []);
      React.useEffect(function () {
        let alive = true;
        postJson('merge/options', {}).then(function (payload) {
          if (!alive) return;
          setOptions(payload);
          setOptionsError(null);
        }, function (error) {
          if (alive) setOptionsError(errorText(error));
        });
        return function () { alive = false; };
      }, []);

      const sessionPool = options && Array.isArray(options.sessions) && options.sessions.length > 0
        ? options.sessions
        : (Array.isArray(state.sessions) ? state.sessions : []);
      const workspaces = options && Array.isArray(options.workspaces) && options.workspaces.length > 0
        ? options.workspaces
        : (Array.isArray(state.workspaces) ? state.workspaces : []);
      const fallbackPresets = [];
      for (const session of sessionPool) {
        if (typeof session.agentPreset !== 'string' || session.agentPreset.length === 0) continue;
        if (fallbackPresets.some(function (item) { return item.id === session.agentPreset; })) continue;
        fallbackPresets.push({ id: session.agentPreset, name: session.agentPreset, description: '', order: null, isDefault: false });
      }
      const presets = options && Array.isArray(options.presets) && options.presets.length > 0 ? options.presets : fallbackPresets;
      const loadingOptions = options === null && optionsError === null;

      const sourceSet = new Set(ids);
      const candidates = sessionPool.filter(function (session) {
        return session && typeof session.id === 'string' && !session.running && !sourceSet.has(session.id);
      });
      const byId = new Map();
      for (const session of sessionPool) if (session && typeof session.id === 'string') byId.set(session.id, session);
      for (const session of state.sessions || []) if (session && !byId.has(session.id)) byId.set(session.id, session);

      const describeSession = function (id) {
        const session = byId.get(id);
        return session ? sessionTitle(session) : id;
      };

      const targetSession = targetId ? byId.get(targetId) : null;
      const timeRangeOf = function (session) {
        if (session && session.timeRange && typeof session.timeRange.start === 'number' && typeof session.timeRange.end === 'number') return session.timeRange;
        const point = session && typeof session.createdAt === 'number' && isFinite(session.createdAt) ? session.createdAt : 0;
        return { start: point, end: point };
      };
      const formatRange = function (range) {
        const start = formatDate(range.start);
        const end = formatDate(range.end);
        return start === end ? start : start + ' – ' + end;
      };
      const chronological = function (list) {
        const baseIndex = new Map(list.map(function (id, index) { return [id, index]; }));
        return list.slice().sort(function (left, right) {
          const a = timeRangeOf(byId.get(left));
          const b = timeRangeOf(byId.get(right));
          return (a.start - b.start) || (baseIndex.get(left) - baseIndex.get(right));
        });
      };
      // Keep every registered workspace as its own choice. A shared main
      // directory does not make two workspaces interchangeable, and a merged
      // result must be accounted to the selected workspace id.
      const workspaceOptions = [];
      const seenWorkspaceIds = new Set();
      for (const workspace of workspaces) {
        if (!workspace || typeof workspace.id !== 'string' || workspace.id.length === 0) continue;
        const dirs = workspaceDirectoryPaths(workspace);
        if (dirs.length === 0 || seenWorkspaceIds.has(workspace.id)) continue;
        seenWorkspaceIds.add(workspace.id);
        workspaceOptions.push(workspace);
      }
      const targetCwd = targetSession && typeof targetSession.cwd === 'string' ? targetSession.cwd : '';
      const selectedWorkspace = workspaceOptions.find(function (workspace) { return workspace.id === mergeWorkspaceId; }) || null;
      const selectedDirectories = workspaceDirectoryPaths(selectedWorkspace);
      const effectiveDirectory = selectedDirectories.indexOf(mergeDirectory) >= 0 ? mergeDirectory : (selectedDirectories[0] || '');
      const chosenPath = custom ? customPath.trim() : effectiveDirectory;
      const mergeWorkspaceLabel = function (workspace) {
        const dirs = workspaceDirectoryPaths(workspace);
        const title = workspace.title || basename(dirs[0]) || workspace.id;
        return title + ' — ' + (dirs[0] || '') + (dirs.length > 1 ? L('（' + dirs.length + ' 个目录）', ' (' + dirs.length + ' directories)') : '');
      };

      // Only presets that at least one participating session actually ran can be kept.
      const participantPresetIds = [];
      for (const id of [targetId].concat(ids)) {
        if (!id) continue;
        const session = byId.get(id);
        const value = session && typeof session.agentPreset === 'string' ? session.agentPreset : '';
        if (value.length > 0 && participantPresetIds.indexOf(value) === -1) participantPresetIds.push(value);
      }
      const restrictPresets = Boolean(targetId) && options !== null;
      const offeredPresets = restrictPresets
        ? presets.filter(function (item) { return participantPresetIds.indexOf(item.id) !== -1; })
        : presets;

      React.useEffect(function () {
        if (!targetId) { setOrder([]); return; }
        // Default order follows the sessions' time ranges (earliest first); the list can still be adjusted with ↑ ↓.
        setOrder(chronological([targetId].concat(ids.filter(function (id) { return id !== targetId; }))));
      }, [targetId, options]);
      React.useEffect(function () {
        const list = offeredPresets;
        if (list.length === 0) {
          if (preset) setPreset('');
          return;
        }
        if (!presetAuto && preset && list.some(function (item) { return item.id === preset; })) return;
        const wantedTarget = targetSession && typeof targetSession.agentPreset === 'string' ? targetSession.agentPreset : '';
        const preferred = options && typeof options.defaultPreset === 'string' ? options.defaultPreset : '';
        const fallback = list.find(function (item) { return item.id === preferred; }) || list.find(function (item) { return item.isDefault; }) || list[0];
        const wanted = wantedTarget.length > 0 && list.some(function (item) { return item.id === wantedTarget; }) ? wantedTarget : (fallback ? fallback.id : '');
        if (wanted && wanted !== preset) setPreset(wanted);
      }, [targetId, options, preset, presetAuto]);
      React.useEffect(function () {
        if (!pathAuto) return;
        const preferred = preferredMergeWorkspace(workspaceOptions, targetId ? targetSession : null);
        if (!preferred.workspace) {
          if (mergeWorkspaceId) setMergeWorkspaceId('');
          if (mergeDirectory) setMergeDirectory('');
          return;
        }
        if (preferred.workspaceId !== mergeWorkspaceId) setMergeWorkspaceId(preferred.workspaceId);
        if (preferred.directory !== mergeDirectory) setMergeDirectory(preferred.directory);
      }, [targetId, options, pathAuto, mergeWorkspaceId, mergeDirectory, targetCwd, workspaces]);

      const displayOrder = targetId
        ? (order.length === ids.length + 1 && order.indexOf(targetId) !== -1 && ids.every(function (id) { return order.indexOf(id) !== -1; })
          ? order
          : chronological([targetId].concat(ids.filter(function (id) { return id !== targetId; }))))
        : [];
      const multiSource = ids.length > 1;
      const moveOrder = function (index, delta) {
        const next = displayOrder.slice();
        const other = index + delta;
        if (other < 0 || other >= next.length) return;
        const swap = next[index];
        next[index] = next[other];
        next[other] = swap;
        setOrder(next);
      };
      const selectedPreset = offeredPresets.find(function (item) { return item.id === preset; });
      const rangeOfId = function (id) { return timeRangeOf(byId.get(id)); };
      // Client-side pre-check mirroring the host: closed time ranges of all
      // participating sessions must be pairwise disjoint (sharing even one
      // instant is an overlap), and newer sessions must stay behind older ones.
      const timeCheckAvailable = options !== null;
      const overlapPairs = [];
      if (targetId && timeCheckAvailable) {
        for (let leftIndex = 0; leftIndex < displayOrder.length; leftIndex++) {
          for (let rightIndex = leftIndex + 1; rightIndex < displayOrder.length; rightIndex++) {
            const a = rangeOfId(displayOrder[leftIndex]);
            const b = rangeOfId(displayOrder[rightIndex]);
            if (a.start <= b.end && b.start <= a.end) overlapPairs.push([displayOrder[leftIndex], displayOrder[rightIndex]]);
          }
        }
      }
      let orderTooNew = false;
      if (targetId && timeCheckAvailable && overlapPairs.length === 0) {
        for (let index = 1; index < displayOrder.length; index++) {
          const previous = rangeOfId(displayOrder[index - 1]);
          const current = rangeOfId(displayOrder[index]);
          if (previous.start > current.start || previous.end > current.start) { orderTooNew = true; break; }
        }
      }
      const scheduleProblem = !targetId || !timeCheckAvailable ? '' : (overlapPairs.length > 0 ? 'overlap' : (orderTooNew ? 'order' : ''));
      const presetOffered = offeredPresets.some(function (item) { return item.id === preset; });
      const canSubmit = Boolean(targetId) && Boolean(preset) && offeredPresets.length > 0 && presetOffered && chosenPath.length > 0
        && scheduleProblem === ''
        && displayOrder.length === ids.length + 1 && displayOrder.indexOf(targetId) !== -1;
      const chooseWorkspace = function (id) {
        setPathAuto(false);
        const next = workspaceOptions.find(function (workspace) { return workspace.id === id; }) || null;
        setMergeWorkspaceId(next ? next.id : '');
        const dirs = workspaceDirectoryPaths(next);
        const preferredDirectory = targetCwd && dirs.some(function (dir) { return comparableFsPath(dir) === comparableFsPath(targetCwd); })
          ? targetCwd
          : (dirs[0] || '');
        setMergeDirectory(preferredDirectory);
      };
      const submit = function () {
        if (!canSubmit) return;
        const payload = {
          sourceIds: ids.slice(),
          targetId: targetId,
          order: displayOrder.slice(),
          preset: preset,
          keepOriginals: keepOriginals === true,
          ...mergeDestinationPayload(custom, selectedWorkspace, chosenPath),
        };
        closeDialog();
        mergeSessions(payload);
      };

      const orderList = h('div', { className: 'dsme-merge-order' }, displayOrder.map(function (id, index) {
        const range = rangeOfId(id);
        return h('div', { key: id, className: 'dsme-merge-item' + (id === targetId ? ' target' : ''), 'data-session-id': id },
          h('span', { className: 'idx' }, String(index + 1)),
          h('span', { className: 'who' },
            h('span', { className: 'name', title: describeSession(id) }, describeSession(id)),
            h('span', { className: 'range', title: L('会话时间范围：', 'Session time range: ') + formatRange(range) }, formatRange(range))),
          h('span', { className: 'role' }, id === targetId ? L('合并到', 'Merge into') : L('来源', 'Source')),
          multiSource ? Btn({ small: true, disabled: index === 0, ariaLabel: L('上移 ', 'Move up ') + describeSession(id), title: L('上移', 'Move up'), onClick: function () { moveOrder(index, -1); } }, '↑') : null,
          multiSource ? Btn({ small: true, disabled: index === displayOrder.length - 1, ariaLabel: L('下移 ', 'Move down ') + describeSession(id), title: L('下移', 'Move down'), onClick: function () { moveOrder(index, 1); } }, '↓') : null);
      }));
      const orderProblem = scheduleProblem === 'overlap'
        ? h('div', { className: 'dsme-error', role: 'alert' },
          L('时间冲突，拒绝合并：', 'Time ranges overlap; merge refused: ')
          + overlapPairs.map(function (pair) {
            return describeSession(pair[0]) + '（' + formatRange(rangeOfId(pair[0])) + '）' + L(' 与 ', ' and ') + describeSession(pair[1]) + '（' + formatRange(rangeOfId(pair[1])) + '）';
          }).join('；')
          + L(' 的有效时间范围有重叠（已剔除各自末尾失败轮与不继承的元事件）。每个会话里的时间不允许有任何重叠，调整顺序也无法合并；请移除时间重叠的会话。时间较新的会话请放在后面。',
            ' effective time ranges overlap (after removing each session\'s trailing failed turns and non-inherited metadata). Each session must occupy a disjoint time range; changing the order cannot fix overlapping ranges. Remove the overlapping sessions. Newer sessions belong later.'))
        : (scheduleProblem === 'order'
          ? h('div', { className: 'dsme-error', role: 'alert' },
            L('顺序不符合时间先后：时间较新的会话必须放在后面，否则拒绝合并。请用 ↑ ↓ 调整为从早到晚的顺序（较早的在前，较新的在后）。',
              'The order is not chronological: newer sessions must be placed later or the merge is refused. Use ↑ ↓ to arrange from earlier to later.'))
          : null);
      const orderSection = h('div', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('会话顺序', 'Session order')),
        targetId
          ? orderList
          : h('div', { className: 'dsme-hint' }, L('选择合并到的会话后，这里会按各会话的有效时间从早到晚列出全部参与者。', 'After choosing the target, every participant is listed here by effective time from earlier to later.')),
        h('span', { className: 'dsme-hint' },
          L('排序规则：时间范围指从会话创建到末尾失败轮之前的有效内容（末尾未正常完成的轮次会整轮剔除，不参与范围计算）。按各会话的有效时间范围从早到晚排列（时间较新的会话必须放在后面）；每个会话里的时间不允许与任何其它会话重叠，时间重叠或把较新的会话放在前面都会被拒绝合并。',
            'Ordering rule: the time range covers effective content from the session creation instant up to, but not including, its trailing failed turns (those unfinished turns are removed and do not count). Arrange sessions by their effective ranges from earlier to later (newer sessions must come later). The ranges of the participating sessions must not overlap at all; overlapping ranges or placing a newer session first makes the merge refused.')),
        orderProblem);

      return h(Modal, {
        title: L('合并会话', 'Merge sessions'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({ key: 'ok', primary: true, disabled: !canSubmit, onClick: submit }, L('确认合并', 'Merge')),
        ],
      },
      h('div', { className: 'dsme-hint' },
        L('已选 ', 'Selected ') + ids.length + L(' 个来源会话：', ' source session(s): ') + ids.map(describeSession).join('、')),
      optionsError
        ? h('div', { className: 'dsme-error' }, L('读取预设信息失败，已使用会话列表中的预设：', 'Could not load presets; using the presets seen in sessions: ') + optionsError)
        : null,
      h('div', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('合并到', 'Merge into')),
        h('select', {
          className: 'dsme-select',
          'aria-label': L('合并到', 'Merge into'),
          value: targetId,
          disabled: loadingOptions || candidates.length === 0,
          onChange: function (event) { setTargetId(event.target.value); },
        },
        h('option', { value: '' }, loadingOptions
          ? L('正在读取会话…', 'Loading sessions…')
          : L('选择要合并到的会话…', 'Choose the session to merge into…')),
        candidates.map(function (session) {
          const bits = [sessionTitle(session), workspaceLabel(session)];
          if (session.agentPreset) bits.push(session.agentPreset);
          if (session.archived) bits.push(L('已归档', 'archived'));
          return h('option', { key: session.id, value: session.id }, bits.join(' — '));
        })),
        !loadingOptions && candidates.length === 0
          ? h('span', { className: 'dsme-hint' }, L('没有其他可合并到的会话（运行中的会话不能作为合并目标）。', 'No other session can receive the merge (running sessions cannot be a target).'))
          : null),
      orderSection,
      h('div', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('保留的 Agent 预设', 'Agent preset to keep')),
        h('select', {
          className: 'dsme-select',
          'aria-label': L('保留的 Agent 预设', 'Agent preset to keep'),
          value: preset,
          disabled: offeredPresets.length === 0,
          onChange: function (event) { setPreset(event.target.value); setPresetAuto(false); },
        },
        offeredPresets.length === 0
          ? h('option', { value: '' }, targetId
            ? L('所选会话没有可保留的可用预设', 'The selected sessions have no available preset to keep')
            : L('没有可用的 Agent 预设', 'No Agent preset is available'))
          : null,
        offeredPresets.map(function (item) {
          return h('option', { key: item.id, value: item.id },
            (item.name && item.name !== item.id ? item.name + ' (' + item.id + ')' : item.id) + (item.isDefault ? L('（默认）', ' (default)') : ''));
        })),
        targetId && offeredPresets.length === 0
          ? h('div', { className: 'dsme-error', role: 'alert' }, L('参与合并的会话实际使用过的预设在本机都不可用，无法保留其 Agent 环境；请改选其他会话。', 'None of the presets actually used by the participating sessions is available on this machine, so no Agent environment can be kept; choose different sessions.'))
          : null,
        selectedPreset && selectedPreset.description ? h('span', { className: 'dsme-hint' }, selectedPreset.description) : null,
        h('span', { className: 'dsme-hint' },
          L('可选预设来自参与会话实际生效过的预设。合并结果必须保留一份与所选预设一致的初始系统提示作为环境头：目标会话使用该预设时取目标会话的；否则取顺序中第一个使用该预设的来源会话的。其它来源的初始系统提示与前导控制记录仍会丢弃。',
            'Only presets actually run by the participating sessions are offered. The result keeps one initial system prompt consistent with the chosen preset as its environment head: the target\'s own when it ran that preset, otherwise that of the first compatible source in the order. Other sources still lose their initial prompts and bootstrap control records.')),
        targetId && preset
          ? h('span', { className: 'dsme-hint' },
            L('合并后的会话将以该预设运行。与所选预设不一致的历史片段，会剔除其旧系统提示词、工具注册、请求控制与重试记录，只保留对话与工具结果，由该预设重新接管。',
              'The merged session will run under this preset. Segments recorded under another preset lose their old prompts, tool registry, request control and retry records; their conversation and tool results are kept.'))
          : null),
      h('div', { className: 'dsme-field' },
        h('label', { className: 'dsme-check' },
          h('input', {
            type: 'checkbox',
            checked: keepOriginals,
            onChange: function (event) { setKeepOriginals(event.target.checked); },
          }),
          L('保留原会话（不勾选则合并成功后删除参与合并的原会话）', 'Keep original sessions (unchecked: delete every participating original session after a successful merge)')),
        keepOriginals
          ? h('span', { className: 'dsme-hint' }, L('合并结果是一个新会话；原会话保持不变。', 'The result is a new session; the original sessions stay untouched.'))
          : h('div', { className: 'dsme-error' },
            L('警告：合并成功后，以下原会话将被永久删除，无法撤销：', 'Warning: after a successful merge these original sessions are deleted permanently: ') + displayOrder.map(describeSession).join('、')
            + L('。其中「占用中」的原会话会先解除占用与写入句柄再删除；仍在运行或无法确认释放的原会话不会被强行终止，会保留并在结果中提示。',
              '. Any Held original is released from its live holder and write handle before deletion. An original that is still running or cannot be confirmed released is never forcibly terminated; it is kept and reported in the result.'))),
      h('div', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('合并后会话的工作区', 'Workspace of the merged session')),
        h('select', {
          className: 'dsme-select',
          'aria-label': L('合并后会话的工作区', 'Workspace of the merged session'),
          value: mergeWorkspaceId,
          disabled: custom || workspaceOptions.length === 0,
          onChange: function (event) { chooseWorkspace(event.target.value); },
        },
        workspaceOptions.length === 0
          ? h('option', { value: '' }, L('没有已注册的工作区', 'No registered workspace'))
          : null,
        workspaceOptions.map(function (workspace) {
          return h('option', { key: workspace.id, value: workspace.id }, mergeWorkspaceLabel(workspace));
        })),
        selectedWorkspace && selectedDirectories.length > 1 && !custom
          ? h('div', { className: 'dsme-field' },
            h('span', { className: 'lbl' }, L('合并结果的工作目录（该工作区拥有 ' + selectedDirectories.length + ' 个目录）', 'Working directory of the merged result (this workspace owns ' + selectedDirectories.length + ')')),
            h('select', {
              className: 'dsme-select',
              value: effectiveDirectory,
              'aria-label': L('合并结果的工作目录', 'Working directory of the merged result'),
              onChange: function (event) { setPathAuto(false); setMergeDirectory(event.target.value); },
            }, selectedDirectories.map(function (dir) {
              return h('option', { key: dir, value: dir }, dir);
            })),
            h('span', { className: 'dsme-hint' }, L('新会话将使用所选目录作为工作目录：', 'The new session will use this directory as its working directory: ') + effectiveDirectory))
          : null,
        h('label', { className: 'dsme-check' },
          h('input', {
            type: 'checkbox',
            checked: custom,
            onChange: function (event) { setCustom(event.target.checked); },
          }),
          L('使用其他路径（必须已存在）', 'Use another path (must already exist)')),
        custom ? h('input', {
          className: 'dsme-input',
          value: customPath,
          placeholder: 'D:\\path\\to\\workspace',
          'aria-label': L('合并后会话的工作区路径', 'Workspace path of the merged session'),
          onChange: function (event) { setCustomPath(event.target.value); },
        }) : null,
        h('span', { className: 'dsme-hint' },
          L('已注册工作区按工作区身份精确写入，不会按目录去重：多个工作区共享同一主目录时会分别列出，可分别选择。',
            'Registered workspaces are stored by workspace identity and are never deduplicated by directory: workspaces sharing one main directory stay listed separately and can each be selected.'))),
      h('div', { className: 'dsme-preview dsme-merge-preview', 'aria-label': L('合并顺序预览', 'Merge order preview') },
        displayOrder.length > 0
          ? displayOrder.map(function (id, index) {
            return h(React.Fragment, { key: id },
              index > 0 ? h('span', { 'aria-hidden': 'true' }, '→') : null,
              h('span', null, describeSession(id)));
          })
          : h('span', null, L('尚未选择合并到的会话。', 'No target session chosen yet.'))),
      h('div', { className: 'dsme-hint' },
        L('合并顺序按各会话的有效时间从早到晚排列，每个会话的有效时间范围不允许有任何重叠。所有参与会话（包括目标与每个来源）都会先剔除各自末尾所有未正常完成的轮次（含其中的用户消息与工具记录），这些失败轮不参与时间范围计算；作为来源的会话从各自第 1 条真实用户消息开始保留，丢弃其初始系统提示词等前导内容（仅目标未使用所选预设时，会取首个兼容来源的初始系统提示作为环境头）。目标会话的标题会作为合并结果的标题。',
          'Sessions are merged from earlier to later effective time and their effective time ranges must not overlap. Every participant (the target and each source) first drops its trailing run of unfinished / failed turns, including the user messages and tool records inside them; those failed turns do not count towards the time range. Source sessions are kept from their first real user message, without their initial prompts or bootstrap records (only when the target did not run the selected preset does the first compatible source donate its initial system prompt as the environment head). The target\'s title becomes the title of the result.')));
    }

    function MoveDialog(props) {
      const state = useStore();
      const ids = Array.isArray(props.ids) ? props.ids : [];
      const workspaces = Array.isArray(state.workspaces) ? state.workspaces : [];
      // DSH 0.4 workspaces are identified by id and may own several directories;
      // several workspaces may also share one directory. Never filter or key the
      // choices by `path` alone.
      const candidates = workspaces.filter(function (workspace) {
        return workspace && workspaceDirectoryPaths(workspace).length > 0;
      });
      const sourceWorkspaceIds = new Set();
      for (const id of ids) {
        const session = findSession(id);
        if (session && typeof session.workspaceId === 'string' && session.workspaceId.length > 0) sourceWorkspaceIds.add(session.workspaceId);
      }
      const preferred = candidates.find(function (workspace) { return !sourceWorkspaceIds.has(workspace.id); }) || candidates[0] || null;
      const pairWorkspace = React.useState(preferred ? preferred.id : '');
      const targetWorkspaceId = pairWorkspace[0];
      const setTargetWorkspaceId = pairWorkspace[1];
      const pairDirectory = React.useState(preferred ? (workspaceDirectoryPaths(preferred)[0] || '') : '');
      const targetDirectory = pairDirectory[0];
      const setTargetDirectory = pairDirectory[1];
      const pairCustom = React.useState(false);
      const custom = pairCustom[0];
      const setCustom = pairCustom[1];
      const pairPath = React.useState('');
      const customPath = pairPath[0];
      const setCustomPath = pairPath[1];
      React.useEffect(function () {
        if (!store.state.loaded && !store.state.loading) refresh().catch(function () {});
      }, []);
      React.useEffect(function () {
        if (candidates.length === 0) return;
        if (!candidates.some(function (workspace) { return workspace.id === targetWorkspaceId; })) {
          const next = preferred || candidates[0];
          setTargetWorkspaceId(next.id);
          setTargetDirectory(workspaceDirectoryPaths(next)[0] || '');
        }
      }, [targetWorkspaceId, candidates.length]);
      const selectedWorkspace = candidates.find(function (workspace) { return workspace.id === targetWorkspaceId; }) || null;
      const directories = workspaceDirectoryPaths(selectedWorkspace);
      const effectiveDirectory = directories.indexOf(targetDirectory) >= 0 ? targetDirectory : (directories[0] || '');
      const chosen = custom ? customPath.trim() : effectiveDirectory;
      const dependentCount = dependentContextIds(props.ids, state.sessions || []).length;
      const chooseWorkspace = function (id) {
        const next = candidates.find(function (workspace) { return workspace.id === id; }) || null;
        setTargetWorkspaceId(id);
        setTargetDirectory(next ? (workspaceDirectoryPaths(next)[0] || '') : '');
      };
      const workspaceLabel = function (workspace) {
        const dirs = workspaceDirectoryPaths(workspace);
        const title = workspace.title || basename(dirs[0]) || workspace.id;
        return title + ' — ' + (dirs[0] || '') + (dirs.length > 1 ? L('（' + dirs.length + ' 个目录）', ' (' + dirs.length + ' directories)') : '');
      };

      return h(Modal, {
        title: L('移动会话', 'Move sessions'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({
            key: 'ok',
            primary: true,
            disabled: chosen.length === 0,
            onClick: function () {
              if (chosen.length === 0) return;
              closeDialog();
              moveSessions(ids.slice(), chosen, custom ? undefined : (selectedWorkspace ? selectedWorkspace.id : undefined));
            },
          }, L('移动', 'Move')),
        ],
      },
      h('div', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('目标工作区', 'Destination workspace')),
        h('select', {
          className: 'dsme-select',
          value: targetWorkspaceId,
          disabled: custom || candidates.length === 0,
          'aria-label': L('目标工作区', 'Destination workspace'),
          onChange: function (event) { chooseWorkspace(event.target.value); },
        },
        candidates.length === 0
          ? h('option', { value: '' }, L('没有可用工作区', 'No workspace available'))
          : candidates.map(function (workspace) {
            return h('option', { key: workspace.id, value: workspace.id }, workspaceLabel(workspace));
          })),
        candidates.length === 0
          ? h('span', { className: 'dsme-hint' }, L('没有可用工作区，可以勾选“使用其他路径”填写一个已存在的目录。', 'No workspace available; tick "Use another path" and enter an existing directory instead.'))
          : null),
      selectedWorkspace && directories.length > 1 && !custom
        ? h('div', { className: 'dsme-field' },
          h('span', { className: 'lbl' }, L('目标目录（该工作区拥有 ' + directories.length + ' 个目录）', 'Destination directory (this workspace owns ' + directories.length + ')')),
          h('select', {
            className: 'dsme-select',
            value: effectiveDirectory,
            'aria-label': L('目标目录', 'Destination directory'),
            onChange: function (event) { setTargetDirectory(event.target.value); },
          },
          directories.map(function (dir) {
            return h('option', { key: dir, value: dir }, dir);
          })),
          h('span', { className: 'dsme-hint' }, L('将移动到所选目录：', 'Destination: ') + effectiveDirectory +
            L('。同一工作区内换目录会更新会话工作目录，但不会重复记账。', '. Moving to another directory of the same workspace updates the session working directory without double-accounting it.')))
        : null,
      h('label', { className: 'dsme-check' },
        h('input', {
          type: 'checkbox',
          checked: custom,
          onChange: function (event) { setCustom(event.target.checked); },
        }),
        L('使用其他路径（必须已存在）', 'Use another path (must already exist)')),
      custom ? h('input', {
        className: 'dsme-input',
        value: customPath,
        placeholder: 'D:\\path\\to\\workspace',
        onChange: function (event) { setCustomPath(event.target.value); },
      }) : null,
      h('div', { className: 'dsme-hint' },
        L('将移动 ', 'Move ') + ids.length + L(' 个会话', ' session(s)') +
        (dependentCount > 0
          ? L('，其名下 ' + dependentCount + ' 个子智能体上下文会一并迁移', ', together with its ' + dependentCount + ' subagent context(s)')
          : '') +
        L('。运行中的会话或子智能体不能移动；若根会话已在目标工作区，再次移动会补齐仍留在旧目录的子智能体上下文。若多个工作区共享同一目录，请直接选择目标工作区。',
          '. Running sessions or subagents cannot be moved; if a root already sits in the destination workspace, moving it again finishes relocating any subagent contexts still left in the old directory. When several workspaces share one directory, pick the destination workspace explicitly.')));
    }

    function DeleteDialog(props) {
      const state = useStore();
      const pair = React.useState(true);
      const removeDrafts = pair[0];
      const setRemoveDrafts = pair[1];
      const titles = props.ids.slice(0, 5).map(function (id) {
        const session = findSession(id);
        return session ? sessionTitle(session) : id;
      });
      const dependent = dependentContextIds(props.ids, state.sessions || []);
      const dependentTitles = dependent.slice(0, 5).map(function (id) {
        const session = findSession(id);
        return session ? sessionTitle(session) : id;
      });
      const intro = dependent.length > 0
        ? L('将永久删除 ' + props.ids.length + ' 个所选会话，并连同其 ' + dependent.length + ' 个子智能体上下文一并删除（会话日志与索引记录；共享附件对象会保留）。此操作无法撤销。',
          'Permanently delete ' + props.ids.length + ' selected session(s) together with ' + dependent.length + ' subagent context(s): their session logs and index records are removed (shared attachment objects are kept). This cannot be undone.')
        : L('将永久删除 ' + props.ids.length + ' 个所选会话的会话日志与索引记录（共享附件对象会保留），此操作无法撤销。',
          'Permanently delete the session log(s) and index record(s) of ' + props.ids.length + ' selected session(s); shared attachment objects are kept. This cannot be undone.');
      return h(Modal, {
        title: L('删除会话', 'Delete sessions'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({
            key: 'ok',
            danger: true,
            onClick: function () { closeDialog(); deleteSessions(props.ids.slice(), removeDrafts); },
          }, L('删除', 'Delete')),
        ],
      },
      h('div', null, intro),
      h('div', { className: 'dsme-mono' }, titles.join(' · ') + (props.ids.length > 5 ? ' …' : '')),
      h('div', { className: 'dsme-hint' },
        L('删除本身不会停止运行中的会话，也不会释放被占用的写入句柄；若提示写入句柄被占用，请先对未运行的会话执行“释放占用”并确认，再重试删除。',
          'Deletion never stops running sessions or releases held write handles by itself; if deletion reports a held write handle, first use Release on the non-running session, confirm, and retry.')),
      dependent.length > 0
        ? h('div', { className: 'dsme-error' },
          L('警告：以下子智能体上下文将随所选父会话一并永久删除（无论当前是否显示或已勾选）：', 'Warning: these subagent contexts are permanently deleted with the selected parent session(s), whether or not they are currently shown or selected: ')
          + dependentTitles.join(' · ') + (dependent.length > 5 ? ' …' : ''))
        : null,
      h('label', { className: 'dsme-check' },
        h('input', {
          type: 'checkbox',
          checked: removeDrafts,
          onChange: function (event) { setRemoveDrafts(event.target.checked); },
        }),
        L('同时删除这些会话及被级联子会话的浏览器草稿', 'Also delete browser drafts of these sessions and cascaded subagent contexts')));
    }

    function StopDialog(props) {
      const state = useStore();
      const pair = React.useState(false);
      const acknowledged = pair[0];
      const setAcknowledged = pair[1];
      const ids = Array.isArray(props.ids) ? props.ids : [];
      const targets = ids.map(function (id) { return findSession(id); });
      const anyRunning = targets.some(function (session) { return Boolean(session && session.running === true); });
      const heldCount = targets.filter(function (session) {
        return Boolean(session && session.running !== true && session.live === true);
      }).length;
      const titles = ids.slice(0, 5).map(function (id) {
        const session = findSession(id);
        return session ? sessionTitle(session) : id;
      });
      const missing = ids.filter(function (id) { return !findSession(id); }).length;
      return h(Modal, {
        title: anyRunning
          ? L('再次确认：停止运行中的会话', 'Second confirmation: stop running session')
          : L('再次确认：释放会话占用', 'Second confirmation: release session hold'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({
            key: 'ok',
            danger: true,
            disabled: !acknowledged,
            onClick: function () {
              if (!acknowledged) return;
              closeDialog();
              stopSessions(ids.slice());
            },
          }, anyRunning ? L('确认停止并释放', 'Confirm stop and release') : L('确认释放会话占用', 'Confirm release')),
        ],
      },
      h('div', { className: 'dsme-error' },
        L('这是强制停止或释放操作。请务必先确认：没有智能体或后台任务正在为这个会话运行。',
          'This is a forced stop or release. First make absolutely sure that no agent or background task is still running for this session.')),
      h('div', null,
        L('停止或释放会取消正在运行的轮次（如有）、丢弃尚未处理的排队输入，并关闭该会话的实时持有与写入句柄，让它恢复空闲并可被删除。',
          'Stopping or releasing cancels a running turn (if any), discards queued input that has not been processed, and closes the live holder and write handle so the session can become idle and be deleted.')),
      heldCount > 0
        ? h('div', { className: 'dsme-hint' },
          L('“占用中”表示该会话当前未运行，但本 DSH 进程仍保留它的实时 Agent/Session 与写入句柄，因此会阻止删除。释放只关闭该写入句柄，不会删除会话日志；如果该会话仍在使用，请先取消。',
            '“Held” means the session is not running, but this DSH process still keeps its live Agent/Session and write handle, which blocks deletion. Releasing only closes that write handle and does not delete the session log; cancel if the session is still in use.'))
        : null,
      h('div', null,
        L('如果模型仍在生成、工具仍在执行、会话正在等待审批，或者后台任务仍在运行，请不要继续：中断可能造成输出不完整、工具执行不完整，外部副作用无法撤销。',
          'Do not continue if a model is still generating, a tool is still executing, the session is waiting for approval, or background work is still running: interruption may leave output or tool calls incomplete, and external side effects cannot be undone.')),
      titles.length > 0 ? h('div', { className: 'dsme-mono' }, titles.join(' · ') + (ids.length > 5 ? ' …' : '')) : null,
      missing > 0 ? h('div', { className: 'dsme-hint' }, L('有 ' + missing + ' 个目标不在当前列表快照中，将按会话 ID 处理。', missing + ' target(s) are not in the current list snapshot and will be handled by session id.')) : null,
      h('label', { className: 'dsme-check' },
        h('input', {
          type: 'checkbox',
          checked: acknowledged,
          onChange: function (event) { setAcknowledged(event.target.checked); },
        }),
        L('我已确认没有智能体或后台任务在运行，了解停止或释放可能中断相关任务并丢失未处理的输入，仍要继续',
          'I have confirmed that no agent or background task is running, understand that stopping or releasing may interrupt work and lose unprocessed input, and still want to continue')));
    }

    function ExportDialog(props) {
      const pairFormat = React.useState(platformFormat);
      const format = pairFormat[0];
      const setFormat = pairFormat[1];
      const pairDrafts = React.useState(true);
      const includeDrafts = pairDrafts[0];
      const setIncludeDrafts = pairDrafts[1];
      const radio = function (value, label) {
        return h('label', { className: 'dsme-check' },
          h('input', {
            type: 'radio',
            name: 'dsme-export-format',
            checked: format === value,
            onChange: function () { setFormat(value); },
          }),
          label);
      };
      return h(Modal, {
        title: L('导出会话', 'Export sessions'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({
            key: 'ok',
            primary: true,
            onClick: function () { closeDialog(); exportSessions(props.ids.slice(), format, includeDrafts); },
          }, L('导出', 'Export')),
        ],
      },
      h('div', null, L('将导出 ', 'Export ') + props.ids.length + L(' 个会话；压缩包包含会话日志、附件和清单。', ' session(s); the archive contains logs, attachments and a manifest.')),
      h('div', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('格式', 'Format')),
        radio('zip', 'ZIP (.zip) — Windows'),
        radio('targz', 'TAR.GZ (.tar.gz) — Linux / macOS')),
      h('label', { className: 'dsme-check' },
        h('input', {
          type: 'checkbox',
          checked: includeDrafts,
          onChange: function (event) { setIncludeDrafts(event.target.checked); },
        }),
        L('包含浏览器中的草稿', 'Include browser drafts')));
    }

    function ImportDialog(props) {
      const state = useStore();
      const pairFile = React.useState(null);
      const file = pairFile[0];
      const setFile = pairFile[1];
      const pairTarget = React.useState(props.targetPath || '');
      const target = pairTarget[0];
      const setTarget = pairTarget[1];
      const pairCustom = React.useState(false);
      const custom = pairCustom[0];
      const setCustom = pairCustom[1];
      const pairPath = React.useState('');
      const customPath = pairPath[0];
      const setCustomPath = pairPath[1];
      React.useEffect(function () {
        if (!store.state.loaded && !store.state.loading) refresh().catch(function () {});
      }, []);
      React.useEffect(function () {
        if (!target && state.workspaces.length > 0) setTarget(state.workspaces[0].path);
      }, [target, state.workspaces.length]);
      const chosen = custom ? customPath.trim() : target;
      return h(Modal, {
        title: L('导入会话', 'Import sessions'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({
            key: 'ok',
            primary: true,
            disabled: !file || chosen.length === 0,
            onClick: function () { closeDialog(); runImport(file, chosen); },
          }, L('导入', 'Import')),
        ],
      },
      h('label', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('会话压缩包（.zip / .tar.gz）', 'Session archive (.zip / .tar.gz)')),
        h('input', {
          className: 'dsme-input',
          type: 'file',
          accept: '.zip,.tar.gz,.tgz,application/zip,application/gzip',
          onChange: function (event) { setFile(event.target.files && event.target.files[0] ? event.target.files[0] : null); },
        })),
      h('div', { className: 'dsme-field' },
        h('span', { className: 'lbl' }, L('还原到工作区', 'Restore into workspace')),
        h('select', {
          className: 'dsme-select',
          value: target,
          disabled: custom,
          onChange: function (event) { setTarget(event.target.value); },
        },
        state.workspaces.map(function (workspace) {
          return h('option', { key: workspace.id, value: workspace.path },
            (workspace.title || basename(workspace.path) || workspace.id) + ' — ' + workspace.path);
        }))),
      h('label', { className: 'dsme-check' },
        h('input', {
          type: 'checkbox',
          checked: custom,
          onChange: function (event) { setCustom(event.target.checked); },
        }),
        L('使用其他路径（必须已存在）', 'Use another path (must already exist)')),
      custom ? h('input', {
        className: 'dsme-input',
        value: customPath,
        placeholder: 'D:\\path\\to\\workspace',
        onChange: function (event) { setCustomPath(event.target.value); },
      }) : null,
      h('div', { className: 'dsme-hint' },
        L('导入包里的草稿会写回浏览器 localStorage；已有内容的同名草稿会被保留。',
          'Drafts in the package are written back to browser localStorage; existing non-empty drafts are kept.')));
    }

    function CacheDialog() {
      const state = useStore();
      const cache = state.cache;
      React.useEffect(function () {
        if (!store.state.cache && !store.state.loading) refresh().catch(function () {});
      }, []);
      const ready = Boolean(cache && cache.available && !cache.error && typeof cache.orphanCount === 'number');
      const orphanCount = ready ? cache.orphanCount : 0;
      return h(Modal, {
        title: L('清理会话缓存', 'Clean session cache'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({
            key: 'ok',
            danger: true,
            disabled: !ready || orphanCount === 0 || state.cacheCleaning,
            onClick: function () { closeDialog(); cleanSessionCache(); },
          }, L('清理', 'Clean')),
        ],
      },
      h('div', null, L('将比对会话目录与投影缓存目录，只删除缓存目录中无对应会话的 .json 文件。',
        'Compares the session folders with the projection-cache folder and removes only .json cache files that have no matching session.')),
      ready ? h('div', { className: 'dsme-mono' }, cache.dir) : null,
      ready
        ? h('div', { className: 'dsme-status' },
          h('span', null, L('会话目录：', 'Session folders: '), h('b', null, String(cache.sessionCount))),
          h('span', null, L('缓存文件：', 'Cache files: '), h('b', null, String(cache.fileCount))),
          h('span', null, L('将删除：', 'To remove: '), h('b', null, String(orphanCount))),
          h('span', null, L('保留：', 'Kept: '), h('b', null, String(cache.keptCount))))
        : cache && cache.error
          ? h('div', { className: 'dsme-error' }, L('读取缓存状态失败：', 'Failed to read cache status: ') + cache.error)
          : h('div', { className: 'dsme-hint' }, L('正在读取缓存状态…', 'Reading cache status…')),
      ready && cache.skippedCount > 0
        ? h('div', { className: 'dsme-hint' }, L('另有 ', 'Also ') + cache.skippedCount + L(' 个非 .json 条目保持不动。', ' non-.json entr(ies) left untouched.'))
        : null,
      h('div', { className: 'dsme-hint' },
        L('不会删除会话日志、会话目录、工作区或 .dsh 下的其他文件，也不会重建缺失的缓存。',
          'Session logs, session folders, workspaces and any other files under .dsh are never touched. Missing cache records are not rebuilt.')));
    }

    function PreviewDialog(props) {
      const state = useStore();
      const pair = React.useState(null);
      const payload = pair[0];
      const setPayload = pair[1];
      const pairError = React.useState(null);
      const error = pairError[0];
      const setError = pairError[1];
      const session = findSession(props.id);
      const title = props.title || (session ? sessionTitle(session) : props.id);
      React.useEffect(function () {
        let alive = true;
        postJson('preview', { id: props.id }).then(function (result) {
          if (!alive) return;
          setPayload(result);
        }).catch(function (failure) {
          if (alive) setError(errorText(failure));
        });
        return function () { alive = false; };
      }, [props.id]);
      const preview = payload && payload.preview ? payload.preview : null;
      const items = preview && Array.isArray(preview.items) ? preview.items : [];
      const stats = preview && preview.stats ? preview.stats : {};
      const body = [];
      body.push(h('div', { key: 'meta', className: 'dsme-preview-meta' },
        h('span', null, L('只读预览', 'Read-only preview')),
        payload && payload.session ? h('span', null, payload.session.archived ? L('已归档', 'Archived') : L('未归档', 'Not archived')) : null,
        preview ? h('span', null, L('事件 ', 'Events ') + (stats.events || 0)) : null,
        preview ? h('span', null, L('对话项 ', 'Items ') + (stats.totalItems || 0)) : null,
        preview && stats.omittedItems > 0 ? h('span', null, L('略去中间 ', 'Middle omitted ') + stats.omittedItems + L(' 项', ' items')) : null,
        preview && stats.truncatedItems > 0 ? h('span', null, L('长文本已缩略 ', 'Long text shortened: ') + stats.truncatedItems) : null));
      body.push(h('div', { key: 'hint', className: 'dsme-hint' },
        L('只读预览不会取消归档、不会打开 DSH 聊天、也不会修改会话日志。这里仅显示你发送的消息、助手可见回答以及工具调用与结果；隐藏推理与内部注入内容不显示。',
          'Read-only preview never unarchives, opens DSH chat or modifies the log. It shows only messages you sent, the assistant’s visible answers, and tool calls/results; hidden reasoning and internal injections are omitted.')));
      if (error) body.push(h('div', { key: 'error', className: 'dsme-error' }, L('无法读取会话预览：', 'Cannot read the session preview: ') + error));
      else if (!preview) body.push(h('div', { key: 'loading', className: 'dsme-hint' }, Spinner(), L(' 正在只读载入会话…', ' Loading the session in read-only mode…')));
      else if (items.length === 0) body.push(h('div', { key: 'empty', className: 'dsme-empty' }, L('会话日志里没有可显示的对话内容。', 'The session log contains no displayable conversation.')));
      else {
        body.push(h('div', { key: 'stream', className: 'dsme-preview-stream' }, items.map(function (item, index) {
          const key = String(index) + '-' + String(item.seq);
          if (item.kind === 'user') {
            return h('div', { key: key, className: 'dsme-preview-msg user' },
              h('div', { className: 'dsme-preview-label' }, L('用户', 'User'), item.time ? ' · ' + formatTimestamp(item.time) : ''),
              h('div', { className: 'dsme-preview-text' }, item.text));
          }
          if (item.kind === 'assistant') {
            return h('div', { key: key, className: 'dsme-preview-msg assistant' },
              h('div', { className: 'dsme-preview-label' }, L('助手', 'Assistant') + (item.final ? L(' · 最终回答', ' · final answer') : '') + (item.time ? ' · ' + formatTimestamp(item.time) : '')),
              h('div', { className: 'dsme-preview-text' }, item.text));
          }
          if (item.kind === 'tool-call') {
            return h('details', { key: key, className: 'dsme-preview-tool' },
              h('summary', null, L('工具调用 · ', 'Tool call · ') + (item.name || 'tool')),
              h('pre', null, item.text || L('（无参数）', '(no arguments)')));
          }
          if (item.kind === 'tool-result') {
            return h('details', { key: key, className: 'dsme-preview-tool' },
              h('summary', null, (item.isError ? L('工具结果（失败） · ', 'Tool result (error) · ') : L('工具结果 · ', 'Tool result · ')) + (item.name || 'tool')),
              h('pre', null, item.text || (item.isError ? L('（工具返回错误，无文本）', '(tool returned an error without text)') : L('（无文本输出）', '(no text output)'))));
          }
          return null;
        })));
      }
      return h(Modal, {
        title: L('只读预览 · ', 'Read-only preview · ') + title,
        wide: true,
        footer: [Btn({ key: 'close', primary: true, onClick: closeDialog }, L('关闭', 'Close'))],
      }, body);
    }

    function UndoDialog(props) {
      const state = useStore();
      const pair = React.useState(null);
      const payload = pair[0];
      const setPayload = pair[1];
      const pairError = React.useState(null);
      const error = pairError[0];
      const setError = pairError[1];
      const session = findSession(props.id);
      React.useEffect(function () {
        let alive = true;
        postJson('undo', { id: props.id, dryRun: true }).then(function (result) {
          if (alive) setPayload(result);
        }).catch(function (failure) {
          if (!alive) return;
          if (failure && failure.code === 'undo-unavailable') {
            setError(L('没有可恢复的上一轮助手最终输出：需要最近一轮之前还存在一轮已完成、带有最终文字回答且没有工具调用的助手输出。',
              'There is no previous completed assistant final answer to restore: before the newest turn there must be a completed turn ending with a final assistant text answer without tool calls.'));
          } else {
            setError(errorText(failure));
          }
        });
        return function () { alive = false; };
      }, [props.id]);
      const plan = payload && payload.plan ? payload.plan : null;
      const target = plan && plan.target ? plan.target : {};
      const blocked = payload && payload.blockedReason ? payload.blockedReason : null;
      const releaseHold = blocked === 'session-held' && payload && payload.canReleaseHold === true;
      const hardBlocked = blocked === 'session-running' || (blocked === 'session-held' && !releaseHold);
      const blockedText = blocked === 'session-running'
        ? L('此会话正在运行，不能撤回；请先在 DSH 停止当前轮次。', 'This session is running and cannot be undone; stop the current turn first.')
        : releaseHold
          ? L('此会话处于“占用中”（未运行，但被本 DSH 进程持有）。继续会先解除实时持有和写入句柄，再撤回日志；确认后一步完成，无需另行释放。请先确保没有智能体或后台任务仍在为该会话工作。',
            'This session is Held: not running, but kept live with a write handle by this DSH process. Continuing releases the live holder and write handle, then rewrites the log in one confirmed step; no separate release is needed. Make sure no agent or background task is still working for this session.')
          : blocked === 'session-held'
            ? L('此会话处于“占用中”，当前无法确认释放，不能撤回。', 'This session is Held and its release cannot be confirmed; it cannot be undone.')
          : null;
      const body = [];
      if (error) body.push(h('div', { key: 'error', className: 'dsme-error' }, error));
      else if (!plan) body.push(h('div', { key: 'loading', className: 'dsme-hint' }, Spinner(), L(' 正在核对可恢复的检查点…', ' Checking the restore checkpoint…')));
      else {
        body.push(h('div', { key: 'warn', className: 'dsme-error' },
          L('撤回会删除最近一轮及其后的会话事件，并把日志重写到上一轮助手最终输出完成时的状态。原日志会先备份为同目录的 .undo-backup-*.bak 文件，随后原子替换。',
            'Undo removes the newest turn and any later events, rewriting the log to the state after the previous completed assistant final answer. The original log is first backed up beside it as .undo-backup-*.bak, then atomically replaced.')));
        body.push(h('div', { key: 'counts', className: 'dsme-status' },
          h('span', null, L('保留事件：', 'Events kept: '), h('b', null, String(plan.keptEvents))),
          h('span', null, L('移除事件：', 'Events removed: '), h('b', null, String(plan.removedEvents))),
          h('span', null, L('移除轮次：', 'Turns removed: '), h('b', null, String((plan.removedTurns || []).length)))));
        if (plan.undoneFinal) {
          body.push(h('div', { key: 'undone', className: 'dsme-preview-msg assistant' },
            h('div', { className: 'dsme-preview-label' }, L('将被撤回的最近助手最终回答 · 第 ', 'Latest assistant final answer being undone · turn ') + plan.undoneFinal.turn),
            h('div', { className: 'dsme-preview-text' }, plan.undoneFinal.excerpt || '')));
        }
        body.push(h('div', { key: 'target', className: 'dsme-preview-msg user' },
          h('div', { className: 'dsme-preview-label' }, L('恢复到助手上一轮最终输出 · 第 ', 'Restore to previous assistant final answer · turn ') + (target.turn != null ? target.turn : '—') + (target.outputTime ? ' · ' + formatTimestamp(target.outputTime) : '')),
          h('div', { className: 'dsme-preview-text' }, target.excerpt || '')));
        if (blockedText) body.push(h('div', { key: 'blocked', className: releaseHold ? 'dsme-hint' : 'dsme-error' }, blockedText));
        body.push(h('div', { key: 'hint', className: 'dsme-hint' },
          L('只撤回一轮。若会话还有更早的完整轮次，可再次撤回。已归档会话保持归档；非归档会话恢复后会被 DSH 重新发布以便直接打开，因此随后可能再次显示“占用中”，可直接打开，无需再释放。',
            'Undo removes one turn at a time; if older complete turns remain, you can undo again. Archived sessions stay archived; a non-archived session is announced again to DSH so it can be opened directly, so it may show as Held again afterwards; Open works directly without releasing first.')));
      }
      return h(Modal, {
        title: L('撤回会话到上一轮助手最终输出', 'Undo session to the previous assistant final answer'),
        footer: [
          Btn({ key: 'cancel', onClick: closeDialog }, L('取消', 'Cancel')),
          Btn({
            key: 'ok',
            danger: true,
            disabled: !plan || hardBlocked || state.undoing === true,
            onClick: function () {
              if (!plan || hardBlocked) return;
              const id = props.id;
              closeDialog();
              runUndo(id, releaseHold);
            },
          }, releaseHold ? L('解除占用并撤回', 'Release hold and undo') : L('确认撤回', 'Undo')),
        ],
      }, body);
    }

    function DialogLayer() {
      const state = useStore();
      const dialog = state.dialog;
      let modal = null;
      if (dialog && dialog.kind === 'merge') modal = h(MergeDialog, { key: dialog.key, ids: dialog.ids || [] });
      else if (dialog && dialog.kind === 'move') modal = h(MoveDialog, { key: dialog.key, ids: dialog.ids || [] });
      else if (dialog && dialog.kind === 'delete') modal = h(DeleteDialog, { key: dialog.key, ids: dialog.ids || [] });
      else if (dialog && dialog.kind === 'stop') modal = h(StopDialog, { key: dialog.key, ids: dialog.ids || [] });
      else if (dialog && dialog.kind === 'export') modal = h(ExportDialog, { key: dialog.key, ids: dialog.ids || [] });
      else if (dialog && dialog.kind === 'import') modal = h(ImportDialog, { key: dialog.key, targetPath: dialog.targetPath || '' });
      else if (dialog && dialog.kind === 'cache') modal = h(CacheDialog, { key: dialog.key });
      else if (dialog && dialog.kind === 'preview') modal = h(PreviewDialog, { key: dialog.key, id: dialog.id, title: dialog.title || '' });
      else if (dialog && dialog.kind === 'undo') modal = h(UndoDialog, { key: dialog.key, id: dialog.id });

      const parts = [];
      if (modal) parts.push(modal);
      if (state.busy) {
        parts.push(h('div', { key: 'busy', className: 'dsme-busy' },
          h('div', { className: 'dsme-busy-card' }, h(Spinner, null), h('span', null, state.busy.text))));
      }
      if (state.toast) {
        const tone = state.toast.tone && state.toast.tone !== 'info' ? ' ' + state.toast.tone : '';
        parts.push(h('div', { key: 'toast', className: 'dsme-toast-wrap' },
          h('div', { className: 'dsme-toast' + tone }, state.toast.message)));
      }
      if (parts.length === 0) return null;
      const node = h(React.Fragment, null, parts);
      if (createPortal && typeof document !== 'undefined' && document.body) return createPortal(node, document.body);
      return node;
    }

    // ------------------------------------------------------------------
    // Context menus.
    // ------------------------------------------------------------------

    // Icons rendered by DSH's contextMenu.icon slot. Each key is contributed
    // below so every action in our session/workspace menus gets a semantic,
    // theme-aware outline glyph instead of falling back to text-only rows.
    function menuIconComponent(d) {
      return function DsmeMenuIcon(props) {
        const paths = Array.isArray(d) ? d : [d];
        return h('svg', {
          width: 16,
          height: 16,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
          'data-dsme-icon': props && props.icon && typeof props.icon.key === 'string' ? props.icon.key : 'dsme',
        }, ...paths.map(function (path, index) { return h('path', { key: index, d: path }); }));
      };
    }

    const MENU_ICONS = {
      // Read-only eye for archived preview.
      'dsme.preview': menuIconComponent([
        'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z',
        'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
      ]),
      // Git-style merge into one conversation.
      'dsme.merge': menuIconComponent([
        'M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
        'M18 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
        'M6 21V9a9 9 0 0 0 9 9',
      ]),
      // Folder with an arrow to another workspace.
      'dsme.move': menuIconComponent([
        'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
        'M9 14h8',
        'm14 11 3 3-3 3',
      ]),
      // Download arrow into a backup file.
      'dsme.backup': menuIconComponent([
        'M12 3v11',
        'm7 10 5 5 5-5',
        'M5 21h14',
      ]),
      // Counter-clockwise arrow for restoring the previous final answer.
      'dsme.undo': menuIconComponent([
        'M3 12a9 9 0 1 0 3-6.7L3 8',
        'M3 3v5h5',
      ]),
      // Stop square inside a circle.
      'dsme.stop': menuIconComponent([
        'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
        'M9 9h6v6H9z',
      ]),
      // Open padlock for releasing a live hold.
      'dsme.release': menuIconComponent([
        'M5 11h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2z',
        'M7 11V7a5 5 0 0 1 9.9-1',
      ]),
      // Trash can for permanent deletion.
      'dsme.delete': menuIconComponent([
        'M3 6h18',
        'M8 6V4h8v2',
        'M5 6l1 14h12l1-14',
        'M10 10v6M14 10v6',
      ]),
      // Upload arrow into the workspace for import.
      'dsme.import': menuIconComponent([
        'M12 16V4',
        'm7 9 5-5 5 5',
        'M4 20h16',
      ]),
    };

    function sessionRunning(id) {
      const session = findSession(id);
      if (session) return Boolean(session.running);
      try {
        const sessions = pluginCtx.get('sessions');
        const snapshot = sessions && sessions.list && typeof sessions.list.getSnapshot === 'function' ? sessions.list.getSnapshot() : null;
        return Boolean(snapshot && snapshot.byId && snapshot.byId[id] && snapshot.byId[id].running);
      } catch { return false; }
    }

    function sessionArchived(id) {
      const session = findSession(id);
      if (session) return Boolean(session.archived);
      try {
        const workspaces = pluginCtx.get('workspaces');
        const snapshot = workspaces && workspaces.list && typeof workspaces.list.getSnapshot === 'function' ? workspaces.list.getSnapshot() : null;
        return Boolean(snapshot && Array.isArray(snapshot.archivedSessionIds) && snapshot.archivedSessionIds.indexOf(id) !== -1);
      } catch { return false; }
    }

    function safeResolve(fn) {
      return function (target, signal) {
        try { return fn(target, signal); } catch (error) {
          try { console.warn('[session-manager] menu resolver failed', error); } catch { /* console unavailable */ }
          return [];
        }
      };
    }

    function parseDshSemver(value) {
      if (typeof value !== 'string') return null;
      const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
      if (!match) return null;
      return {
        core: [Number(match[1]), Number(match[2]), Number(match[3])],
        pre: match[4] ? match[4].split('.').map(function (part) { return /^\d+$/.test(part) ? Number(part) : part; }) : [],
      };
    }

    function compareDshSemver(left, right) {
      for (let index = 0; index < 3; index++) {
        if (left.core[index] !== right.core[index]) return left.core[index] > right.core[index] ? 1 : -1;
      }
      if (left.pre.length === 0 && right.pre.length === 0) return 0;
      if (left.pre.length === 0) return 1;
      if (right.pre.length === 0) return -1;
      const length = Math.max(left.pre.length, right.pre.length);
      for (let index = 0; index < length; index++) {
        const a = left.pre[index];
        const b = right.pre[index];
        if (a === undefined) return -1;
        if (b === undefined) return 1;
        if (a === b) continue;
        const aNumeric = typeof a === 'number';
        const bNumeric = typeof b === 'number';
        if (aNumeric && bNumeric) return a > b ? 1 : -1;
        if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
        return a > b ? 1 : -1;
      }
      return 0;
    }

    function dshUsesNativeDeleteMenu(explicitVersion) {
      let version = explicitVersion;
      if (version === undefined) {
        try {
          const boot = typeof window !== 'undefined' ? window.__DSH_BOOT__ : null;
          version = boot && boot.release && typeof boot.release.version === 'string' ? boot.release.version : '';
        } catch { version = ''; }
      }
      const actual = parseDshSemver(version);
      const firstNativeDelete = parseDshSemver('0.4.1-alpha.2');
      return Boolean(actual && firstNativeDelete && compareDshSemver(actual, firstNativeDelete) >= 0);
    }

    function registerMenus(ctx) {
      if (!ctx.contextMenus || typeof ctx.contextMenus.register !== 'function') return;
      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'session-manager-enhanced.session',
          target: 'session',
          order: 1000,
          resolve: safeResolve(function (target) {
            syncLocale();
            const value = target && typeof target === 'object' ? target : {};
            const id = value.sessionId;
            if (typeof id !== 'string' || id.length === 0) return [];
            const running = sessionRunning(id);
            const archived = sessionArchived(id);
            const session = findSession(id);
            const nativeDeleteMenu = dshUsesNativeDeleteMenu();
            if (session && session.subagent === true) {
              // A subagent context belongs to its parent's lifecycle. It can
              // always be exported alone. DSH 0.4.1-alpha.2+ supplies native
              // Delete, so plugin deletion stays in the manager UI; older DSH
              // keeps the previous context-menu deletion entries below.
              const orphan = session.parentExists !== true;
              const subagentActions = [
                {
                  id: 'dsme.backup',
                  label: L('导出此子智能体上下文（随父会话备份还原）', 'Export this subagent context (backed up and restored with its parent)'),
                  icon: { key: 'dsme.backup' },
                  disabled: running,
                  run: function () { return exportSessions([id], platformFormat(), true); },
                },
              ];
              if (archived || (session && session.archived === true)) {
                subagentActions.unshift({
                  id: 'dsme.preview',
                  label: L('只读预览已归档会话…', 'Preview archived session (read-only)…'),
                  icon: { key: 'dsme.preview' },
                  run: function () { openDialog({ kind: 'preview', id: id, title: sessionTitle(session) }); },
                });
              }
              if (!nativeDeleteMenu) {
                if (orphan) {
                  subagentActions.push({
                    id: 'dsme.delete',
                    label: L('删除此孤儿子智能体会话…', 'Delete this orphaned subagent session…'),
                    icon: { key: 'dsme.delete' },
                    disabled: running,
                    danger: true,
                    separatorBefore: true,
                    run: function () { openDialog({ kind: 'delete', ids: [id] }); },
                  });
                } else {
                  subagentActions.push({
                    id: 'dsme.delete',
                    label: L('删除会话…（需连同父会话一起删除）', 'Delete session… (delete it together with its parent)'),
                    icon: { key: 'dsme.delete' },
                    disabled: true,
                    danger: true,
                    separatorBefore: true,
                    run: function () {},
                  });
                }
              }
              return subagentActions;
            }
            const held = Boolean(session && session.running !== true && session.live === true);
            const actions = [];
            // Normal actions first, in the order used most naturally:
            // read-only look, reorganise, archive a copy.
            if (archived || (session && session.archived === true)) {
              actions.push({
                id: 'dsme.preview',
                label: L('只读预览已归档会话…', 'Preview archived session (read-only)…'),
                icon: { key: 'dsme.preview' },
                run: function () { openDialog({ kind: 'preview', id: id, title: session ? sessionTitle(session) : id }); },
              });
            }
            actions.push(
              {
                id: 'dsme.merge',
                label: L('合并到…', 'Merge into…'),
                icon: { key: 'dsme.merge' },
                disabled: running,
                run: function () { openDialog({ kind: 'merge', ids: [id] }); },
              },
              {
                id: 'dsme.move',
                label: L('移动到另一工作区…', 'Move to another workspace…'),
                icon: { key: 'dsme.move' },
                disabled: running,
                run: function () { openDialog({ kind: 'move', ids: [id] }); },
              },
              {
                id: 'dsme.backup',
                label: L('备份会话', 'Back up session'),
                icon: { key: 'dsme.backup' },
                disabled: running,
                run: function () { return exportSessions([id], platformFormat(), true); },
              },
            );
            // DSH 0.4.1-alpha.2 and later contribute native archive/delete as
            // after-content actions. On those hosts put plugin danger actions
            // in that same tail group so native archive stays in the white
            // group and plugin undo follows native Delete. Older hosts keep
            // the original complete menu, including plugin Release and Delete.
            const undoEnabled = !running && (!session || canUndoSession(session));
            const undoAction = {
              id: 'dsme.undo',
              label: held
                ? L('解除占用并撤回一轮到上一轮助手最终输出…', 'Release hold and undo one turn to the previous assistant final answer…')
                : L('撤回一轮到上一轮助手最终输出…', 'Undo one turn to the previous assistant final answer…'),
              icon: { key: 'dsme.undo' },
              disabled: !undoEnabled,
              danger: true,
              run: function () { openDialog({ kind: 'undo', id: id }); },
            };
            if (nativeDeleteMenu) {
              undoAction.afterContent = true;
              undoAction.order = 800;
              actions.push(undoAction);
              // Native Delete handles idle/held/archived sessions. Running
              // sessions alone keep plugin Stop; release and delete stay in
              // the manager's row actions and bulk toolbar.
              if (running) {
                const stopEnabled = !session || canStopSession(session);
                actions.push({
                  id: 'dsme.stop',
                  label: L('停止运行中的会话…', 'Stop running session…'),
                  icon: { key: 'dsme.stop' },
                  disabled: !stopEnabled,
                  danger: true,
                  afterContent: true,
                  order: 900,
                  run: function () { openDialog({ kind: 'stop', ids: [id] }); },
                });
              }
            } else {
              undoAction.separatorBefore = true;
              actions.push(undoAction);
              const stopEnabled = running ? (!session || canStopSession(session)) : held;
              actions.push({
                id: 'dsme.stop',
                label: running
                  ? L('停止运行中的会话…', 'Stop running session…')
                  : held
                    ? L('释放被占用的会话…', 'Release held session…')
                    : L('释放会话占用（若被锁）…', 'Release session hold (if locked)…'),
                icon: { key: running ? 'dsme.stop' : 'dsme.release' },
                disabled: !stopEnabled,
                danger: true,
                run: function () { openDialog({ kind: 'stop', ids: [id] }); },
              });
              actions.push({
                id: 'dsme.delete',
                label: L('删除会话…', 'Delete session…'),
                icon: { key: 'dsme.delete' },
                disabled: running,
                danger: true,
                run: function () { openDialog({ kind: 'delete', ids: [id] }); },
              });
            }
            return actions;
          }),
        });
      }, 'session manager: session context menu');
      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'session-manager-enhanced.workspace',
          target: 'workspace',
          order: 1000,
          resolve: safeResolve(function (target) {
            syncLocale();
            const value = target && typeof target === 'object' ? target : {};
            const path = typeof value.path === 'string' ? value.path : '';
            const title = typeof value.displayTitle === 'string' ? value.displayTitle : path;
            if (path.length === 0) return [];
            return [
              {
                id: 'dsme.import',
                label: L('导入会话…', 'Import sessions…'),
                icon: { key: 'dsme.import' },
                disabled: path.length === 0,
                separatorBefore: true,
                run: function () { openDialog({ kind: 'import', targetPath: path, workspaceTitle: title }); },
              },
            ];
          }),
        });
      }, 'session manager: workspace context menu');
    }

    // ------------------------------------------------------------------
    // Plugin entry.
    // ------------------------------------------------------------------

    return {
      inject: ['slots', 'contextMenus', 'locale'],
      apply: function (ctx) {
        pluginCtx = ctx;
        syncLocale();
        ensureStyle();
        ctx.effect(function () {
          return function () {
            const element = typeof document !== 'undefined' ? document.getElementById(STYLE_ID) : null;
            if (element) element.remove();
          };
        }, 'session manager: styles');
        ctx.effect(function () {
          const stop = followLocaleChanges();
          return function () { if (typeof stop === 'function') stop(); };
        }, 'session manager: locale changes');
        preferencesMirror = createPreferencesMirror();
        ctx.effect(function () {
          return function () {
            if (preferencesMirror) {
              preferencesMirror.dispose();
              preferencesMirror = null;
            }
          };
        }, 'session manager: view preference bridge');
        preferencesMirror.sync(true).catch(function () {});
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 30,
            label: function () { syncLocale(); return L('会话管理增强版', 'Session manager'); },
          }, SidebarIcon);
        });
        ctx.slots.inject('contextMenu.icon', function () {
          const disposers = Object.keys(MENU_ICONS).map(function (key) {
            return ctx.slots.register({ name: 'contextMenu.icon', key: key }, MENU_ICONS[key]);
          });
          return function () {
            for (const dispose of disposers) {
              try { if (typeof dispose === 'function') dispose(); } catch { /* slot already withdrawn */ }
            }
          };
        });
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, guarded(ManagerPage, L('会话管理器', 'Session manager')));
        });
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({ name: 'shell.overlay', id: PANEL_ID + '.overlay', order: 60 }, guarded(DialogLayer, L('会话管理器', 'Session manager')));
        });
        registerMenus(ctx);
      },
    };
  },
});
