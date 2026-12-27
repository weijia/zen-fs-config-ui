/**
 * Inline CSS injected into the container / shadow root.
 * Uses the `zfui-` prefix to avoid collisions with host styles.
 */
export const STYLES = `
.zfui-root {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
  font-size: 14px;
  color: #1f2937;
  line-height: 1.5;
  box-sizing: border-box;
}
.zfui-root *, .zfui-root *::before, .zfui-root *::after { box-sizing: border-box; }

.zfui-header {
  display: flex; justify-content: space-between; align-items: center;
  margin-bottom: 16px;
}
.zfui-title { font-size: 16px; font-weight: 600; margin: 0; }
.zfui-subtitle { font-size: 12px; color: #6b7280; margin-top: 2px; }

.zfui-section {
  border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px;
  margin-bottom: 16px; background: #fff;
}
.zfui-section-title {
  font-size: 13px; font-weight: 600; color: #374151;
  margin: 0 0 12px 0; display: flex; align-items: center; gap: 6px;
}

.zfui-btn {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 6px 14px; border-radius: 6px; border: 1px solid #d1d5db;
  background: #fff; color: #374151; font-size: 13px; cursor: pointer;
  transition: background .15s;
}
.zfui-btn:hover { background: #f9fafb; }
.zfui-btn-primary { background: #2563eb; border-color: #2563eb; color: #fff; }
.zfui-btn-primary:hover { background: #1d4ed8; }
.zfui-btn-secondary { background: #f3f4f6; border-color: #d1d5db; color: #374151; }
.zfui-btn-secondary:hover { background: #e5e7eb; }
.zfui-btn-danger { color: #dc2626; border-color: #fecaca; }
.zfui-btn-danger:hover { background: #fef2f2; }
.zfui-btn-danger-active { background: #dc2626; color: #fff; border-color: #dc2626; }
.zfui-btn-danger-active:hover { background: #b91c1c; }
.zfui-btn-sm { padding: 3px 10px; font-size: 12px; }
.zfui-btn:disabled { opacity: .5; cursor: not-allowed; }

.zfui-backend-list { list-style: none; padding: 0; margin: 0 0 12px 0; }
.zfui-backend-item {
  display: flex; justify-content: space-between; align-items: center;
  padding: 10px 12px; border: 1px solid #e5e7eb; border-radius: 6px;
  margin-bottom: 8px; background: #fafafa;
}
.zfui-backend-item-primary { border-left: 3px solid #10b981; }
.zfui-backend-item-error { border-left: 3px solid #ef4444; background: #fef2f2; }
.zfui-backend-name { font-weight: 500; font-family: monospace; font-size: 13px; }
.zfui-backend-type { font-size: 12px; color: #6b7280; margin-left: 8px; }
.zfui-backend-error-detail { font-size: 11px; color: #b91c1c; margin-top: 2px; word-break: break-all; }
.zfui-badge {
  display: inline-block; padding: 1px 8px; border-radius: 10px;
  font-size: 11px; font-weight: 500;
}
.zfui-badge-primary { background: #d1fae5; color: #065f46; }
.zfui-badge-error { background: #fee2e2; color: #991b1b; margin-left: 8px; }
.zfui-badge-paused { background: #fef3c7; color: #92400e; margin-left: 8px; }
.zfui-badge-syncing { background: #dbeafe; color: #1e40af; margin-left: 8px; font-variant-numeric: tabular-nums; }
/* 暂停：不是错误，但也不在同步，压暗一档表示「停着」。 */
.zfui-backend-item-paused { opacity: .72; border-left: 3px solid #f59e0b; background: #fffbeb; }
.zfui-backend-item-paused:hover { opacity: 1; }

.zfui-empty {
  text-align: center; color: #9ca3af; font-size: 13px;
  padding: 20px; border: 1px dashed #e5e7eb; border-radius: 6px;
  margin-bottom: 12px;
}

.zfui-modal-overlay {
  position: fixed; inset: 0; background: rgba(0,0,0,.4);
  display: flex; align-items: center; justify-content: center; z-index: 1000;
}
.zfui-modal {
  background: #fff; border-radius: 10px; padding: 24px; width: 90%;
  max-width: 480px; max-height: 90vh; overflow-y: auto;
}
.zfui-modal-title { font-size: 16px; font-weight: 600; margin: 0 0 16px 0; }

.zfui-form-group { margin-bottom: 14px; }
.zfui-form-label {
  display: block; font-size: 13px; font-weight: 500; color: #374151;
  margin-bottom: 4px;
}
.zfui-form-label .zfui-req { color: #dc2626; }
.zfui-form-input, .zfui-form-select {
  width: 100%; padding: 8px 10px; border: 1px solid #d1d5db;
  border-radius: 6px; font-size: 13px; font-family: inherit;
}
.zfui-form-input:focus, .zfui-form-select:focus {
  outline: none; border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37,99,235,.15);
}

.zfui-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 20px; }

.zfui-form-row { display: flex; gap: 8px; align-items: center; }
.zfui-form-error { color: #dc2626; font-size: 12px; margin-top: 4px; padding: 8px; background: #fef2f2; border-radius: 6px; }
.zfui-form-notice { font-size: 12px; line-height: 1.6; color: #92400e; background: #fffbeb; border: 1px solid #f59e0b; border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; }
.zfui-confirm-group { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 10px; }
.zfui-confirm-label { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; color: #374151; cursor: pointer; }
.zfui-confirm-label input { margin-top: 2px; }
.zfui-form-hint { font-size: 11px; color: #6b7280; margin-top: 4px; }
.zfui-divider { height: 1px; background: #e5e7eb; margin: 16px 0; }

.zfui-inline-form {
  border: 1px solid #e5e7eb; border-radius: 8px; padding: 20px;
  background: #fff; margin-top: 12px;
}
.zfui-backend-item-actions { display: flex; gap: 4px; align-items: center; }
.zfui-cfg-str {
  display: block; width: 100%; box-sizing: border-box;
  margin: 4px 0 2px; padding: 4px 6px; font-size: 11px; line-height: 1.4;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: #374151; background: #f3f4f6; border: 1px solid #e5e7eb;
  border-radius: 4px;
}
.zfui-copy-hint {
  font-size: 11px; color: #6b7280; margin-top: 4px;
  font-family: monospace; word-break: break-all;
}

.zfui-loading { text-align: center; color: #6b7280; padding: 40px; }
.zfui-error {
  background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c;
  padding: 12px; border-radius: 6px; margin-bottom: 16px; font-size: 13px;
}
.zfui-error-actions { margin-top: 8px; }

.zfui-group-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 12px; }
.zfui-group-card {
  border: 1px solid #e5e7eb; border-radius: 6px; padding: 12px;
  background: #f9fafb;
}
.zfui-group-card-config { border-left: 3px solid #2563eb; }
.zfui-group-card-data { border-left: 3px solid #15803d; }
.zfui-group-card-name { font-weight: 600; font-size: 13px; }
.zfui-group-kind-config { background: #dbeafe; color: #1d4ed8; }
.zfui-group-kind-data { background: #dcfce7; color: #15803d; }
.zfui-group-kind-hint { font-size: 11px; color: #6b7280; margin-bottom: 4px; }
.zfui-group-card-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.zfui-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.zfui-group-name-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.zfui-group-id { font-size: 11px; color: #6b7280; }
.zfui-group-name-btn { flex-shrink: 0; }
.zfui-group-name-edit { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; width: 100%; }
.zfui-group-name-input { flex: 1; min-width: 160px; }
.zfui-group-name-error { color: #b91c1c; font-size: 12px; }
.zfui-status-line {
  font-size: 11px; color: #4b5563; line-height: 1.7; margin: 6px 0 4px;
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.zfui-status-line.err { color: #b91c1c; }
.zfui-status-refresh {
  padding: 2px 10px; font-size: 11px; cursor: pointer;
  background: #f3f4f6; border: 1px solid #d1d5db; border-radius: 4px;
  color: #374151; flex-shrink: 0;
}
.zfui-status-refresh:hover { background: #e5e7eb; }
.zfui-status-detail { font-size: 11px; color: #6b7280; line-height: 1.7; white-space: pre-line; }
`;
