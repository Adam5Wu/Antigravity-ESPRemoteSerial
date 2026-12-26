/**
 * Sidecar HTTP API helpers, host theme synchronization, and floating toast notifications.
 */

export function apiFetch(path, options = {}, env = globalThis) {
  const win = env.window || env;
  if (win?.sidecar?.fetch) {
    return win.sidecar.fetch(path, options);
  }
  const HeadersCtor = env.Headers || Headers;
  const fetchFn = env.fetch || fetch;
  const headers = new HeadersCtor(options.headers || {});
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetchFn(path, { ...options, headers });
}

export async function apiJson(path, options = {}, env = globalThis) {
  const res = await apiFetch(path, options, env);
  let data = null;
  try {
    data = await res.json();
  } catch {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data;
}

export function apiPost(path, payload = {}, options = {}, env = globalThis) {
  return apiJson(
    path,
    {
      ...options,
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    },
    env
  );
}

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

export function syncThemeScheme(env = globalThis) {
  const doc = env.document;
  const getCS = env.getComputedStyle;
  if (!doc?.documentElement || typeof getCS !== 'function') return;
  const probe = doc.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
  doc.documentElement.appendChild(probe);
  const computed = getCS(probe).color;
  probe.remove();
  const nums = (computed.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) return;
  const scale = computed.startsWith('color(') ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const theme = lum < 0.5 ? 'dark' : 'light';
  if (doc.documentElement.dataset.theme !== theme) {
    doc.documentElement.dataset.theme = theme;
  }
}

export function observeThemeScheme(env = globalThis) {
  syncThemeScheme(env);
  const Observer = env.MutationObserver;
  const doc = env.document;
  if (typeof Observer === 'function' && doc?.documentElement) {
    const obs = new Observer(() => syncThemeScheme(env));
    obs.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ['style'],
    });
    return obs;
  }
  return null;
}
