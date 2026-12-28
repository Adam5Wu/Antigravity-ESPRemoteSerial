/**
 * Sidecar HTTP API helpers, host theme synchronization, and floating toast notifications.
 */
export { apiFetch, apiJson, apiPost } from '../../../shared/ui/sidecarClient.js';
export { observeThemeScheme, syncThemeScheme } from '../../../shared/ui/themeSync.js';

export function hideToast($, state, env = globalThis) {
  const clearT = env.clearTimeout || clearTimeout;
  if (state.toastTimer) {
    clearT(state.toastTimer);
    state.toastTimer = null;
  }
  const el = $('toast');
  if (!el) return;
  el.classList.remove('visible');
  el.setAttribute('aria-hidden', 'true');
}

export function showToast($, state, msg, isError = false, ttlMs = 3200, env = globalThis) {
  const setT = env.setTimeout || setTimeout;
  const clearT = env.clearTimeout || clearTimeout;
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('error', Boolean(isError));
  el.setAttribute('aria-hidden', 'false');
  el.classList.add('visible');
  if (state.toastTimer) clearT(state.toastTimer);
  state.toastTimer = setT(() => {
    state.toastTimer = null;
    el.classList.remove('visible');
    el.setAttribute('aria-hidden', 'true');
  }, ttlMs);
}
