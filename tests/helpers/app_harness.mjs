import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_APP_JS_PATH = join(__dirname, '..', '..', 'sidecars', 'monitor', 'app.js');

export const DEFAULT_APP_ELEMENT_IDS = [
  'header-badge',
  'target-row',
  'target-strip',
  'target-sort',
  'sort-key-label',
  'sort-key-select',
  'sort-dir-btn',
  'empty-state',
  'monitor-section',
  'status-pill',
  'status-text',
  'endpoint-summary',
  'telemetry-label',
  'btn-attach',
  'btn-reboot',
  'btn-pause',
  'btn-mark',
  'btn-stop',
  'btn-stop-label',
  'mark-form',
  'mark-input',
  'mark-cancel',
  'target-drawer',
  'toggle-drawer-btn',
  'edit-target-btn',
  'edit-prev-key',
  'cfg-host',
  'cfg-port',
  'cfg-port-sep',
  'cfg-baud-select',
  'cfg-baud-custom',
  'cfg-nickname',
  'cfg-delete-btn',
  'cfg-cancel-btn',
  'cfg-save-btn',
  'cfg-connect-btn',
  'filter-input',
  'filter-count',
  'filter-clear',
  'toggle-filter',
  'toggle-ts',
  'toggle-wrap',
  'btn-clear',
  'log-viewport',
  'follow-pill',
  'toast',
  'refresh-btn',
];

export function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) set.delete(c);
        else set.add(c);
      } else if (force) set.add(c);
      else set.delete(c);
    },
    contains: (c) => set.has(c),
    toString: () => Array.from(set).join(' '),
  };
}

function makeTextNode(text) {
  const node = {
    textContent: String(text ?? ''),
    _parent: null,
    remove() {
      if (node._parent && Array.isArray(node._parent.children)) {
        const idx = node._parent.children.indexOf(node);
        if (idx !== -1) node._parent.children.splice(idx, 1);
      }
      node._parent = null;
    },
  };
  return node;
}

export function makeElement(tag = 'div', id = '', namespaceURI = null) {
  const listeners = new Map();
  const children = [];
  const attrs = new Map();
  let _text = '';
  let _className = '';
  let _classList = makeClassList();

  function appendSingleNode(node) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string' || typeof node === 'number') {
      const textNode = makeTextNode(node);
      textNode._parent = el;
      children.push(textNode);
    } else if (node._isFragment) {
      for (const child of node.children) {
        if (child && typeof child === 'object') {
          child._parent = el;
        }
        children.push(child);
      }
      node.children.length = 0;
    } else {
      if (node._parent && node._parent !== el && typeof node.remove === 'function') {
        node.remove();
      }
      node._parent = el;
      children.push(node);
    }
  }

  const el = {
    tagName: namespaceURI ? String(tag) : String(tag).toUpperCase(),
    namespaceURI,
    id,
    _parent: null,
    title: '',
    value: '',
    disabled: false,
    style: {
      setProperty: () => {},
    },
    dataset: {},
    clientWidth: 800,
    clientHeight: 600,
    offsetWidth: 0,
    scrollTop: 0,
    scrollHeight: 0,
    children,
    get textContent() {
      return _text;
    },
    set textContent(val) {
      _text = String(val ?? '');
      if (_text === '') {
        for (const child of children) {
          if (child && typeof child === 'object') {
            child._parent = null;
          }
        }
        children.length = 0;
      }
    },
    get childElementCount() {
      return children.length;
    },
    get firstElementChild() {
      return children[0] || null;
    },
    get className() {
      return _className;
    },
    set className(val) {
      _className = String(val || '');
      _classList = makeClassList(_className.split(/\s+/).filter(Boolean));
    },
    get classList() {
      return {
        add: (...cls) => {
          _classList.add(...cls);
          _className = _classList.toString();
        },
        remove: (...cls) => {
          _classList.remove(...cls);
          _className = _classList.toString();
        },
        toggle: (c, f) => {
          _classList.toggle(c, f);
          _className = _classList.toString();
        },
        contains: (c) => _classList.contains(c),
      };
    },
    setAttribute: (k, v) => {
      const str = String(v);
      attrs.set(k, str);
      if (k === 'class') {
        _className = str;
        _classList = makeClassList(_className.split(/\s+/).filter(Boolean));
      }
    },
    getAttribute: (k) => attrs.get(k),
    appendChild: (node) => {
      appendSingleNode(node);
      return node;
    },
    append: (...nodes) => {
      for (const node of nodes) {
        appendSingleNode(node);
      }
    },
    remove: () => {
      if (el._parent && Array.isArray(el._parent.children)) {
        const idx = el._parent.children.indexOf(el);
        if (idx !== -1) el._parent.children.splice(idx, 1);
      }
      el._parent = null;
    },
    querySelector: (selector) => {
      const sel = String(selector || '').trim();
      if (!sel) return null;
      const isClass = sel.startsWith('.');
      const isId = sel.startsWith('#');
      const target = isClass || isId ? sel.slice(1) : sel.toUpperCase();
      const visit = (nodes) => {
        for (const child of nodes) {
          if (!child) continue;
          if (isClass) {
            if (child.classList?.contains?.(target) || String(child.className || '').split(/\s+/).includes(target)) {
              return child;
            }
          } else if (isId) {
            if (child.id === target) return child;
          } else if (String(child.tagName || '').toUpperCase() === target) {
            return child;
          }
          if (Array.isArray(child.children) && child.children.length > 0) {
            const found = visit(child.children);
            if (found) return found;
          }
        }
        return null;
      };
      return visit(children);
    },
    focus: () => {},
    select: () => {},
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch: async (type, ev = {}) => {
      for (const fn of listeners.get(type) || []) {
        await fn({ preventDefault: () => {}, stopPropagation: () => {}, ...ev });
      }
    },
  };
  return el;
}

function createLocalStorageMock(initialLocalStorage = {}) {
  const store = new Map(Object.entries(initialLocalStorage).map(([k, v]) => [String(k), String(v)]));
  return {
    getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => {
      store.set(String(k), String(v));
    },
    removeItem: (k) => {
      store.delete(String(k));
    },
    clear: () => {
      store.clear();
    },
  };
}

export function createAppSandbox(options = {}) {
  const {
    fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, targets: [] }) }),
    confirmDelayMs = null,
    autoHideDelayMs = null,
    initialLocalStorage = {},
    extraElementIds = [],
    appJsPath = DEFAULT_APP_JS_PATH,
  } = options;

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement('div', id));
    return elements.get(id);
  };

  for (const id of [...DEFAULT_APP_ELEMENT_IDS, ...extraElementIds]) {
    getEl(id);
  }
  getEl('btn-stop-label').textContent = 'Stop';

  const docListeners = new Map();
  const timers = [];
  const localStorage = createLocalStorageMock(initialLocalStorage);

  const doc = {
    documentElement: makeElement('html', 'html'),
    visibilityState: 'visible',
    activeElement: null,
    getElementById: getEl,
    createElement: (tag) => makeElement(tag),
    createElementNS: (ns, tag) => makeElement(tag, '', ns),
    createDocumentFragment: () => {
      const frag = {
        _isFragment: true,
        children: [],
        appendChild(n) {
          if (n && n._isFragment) {
            for (const child of n.children) {
              if (child && typeof child === 'object') {
                child._parent = frag;
              }
              frag.children.push(child);
            }
            n.children.length = 0;
          } else if (n !== null && n !== undefined) {
            if (n._parent && n._parent !== frag && typeof n.remove === 'function') {
              n.remove();
            }
            if (typeof n === 'object') {
              n._parent = frag;
            }
            frag.children.push(n);
          }
          return n;
        },
        append(...nodes) {
          for (const n of nodes) {
            if (n === null || n === undefined) continue;
            if (typeof n === 'string' || typeof n === 'number') {
              const textNode = makeTextNode(n);
              textNode._parent = frag;
              frag.children.push(textNode);
            } else {
              frag.appendChild(n);
            }
          }
        },
      };
      return frag;
    },
    createTextNode: (t) => makeTextNode(t),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const sandbox = {
    document: doc,
    window: {
      sidecar: { fetch: fetchImpl },
      localStorage,
      addEventListener: () => {},
    },
    localStorage,
    getComputedStyle: () => ({ color: 'rgb(255, 255, 255)' }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (fn) => {
      const t = setTimeout(fn, 0);
      timers.push(t);
      return t;
    },
    setTimeout: (fn, ms) => {
      let delay = ms;
      if (autoHideDelayMs !== null && ms === 3000) {
        delay = autoHideDelayMs;
      } else if (confirmDelayMs !== null && ms === 1500) {
        delay = confirmDelayMs;
      }
      const t = setTimeout(fn, delay);
      timers.push(t);
      return t;
    },
    clearTimeout,
    setInterval: () => 0,
    URLSearchParams,
    AbortController,
    Headers,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    Date,
    RegExp,
    JSON,
    Promise,
    Set,
    Map,
    Error,
    Intl,
    console,
  };

  function runApp(customCode = null) {
    const code = customCode ?? readFileSync(appJsPath, 'utf-8');
    vm.runInNewContext(code, sandbox, { filename: 'app.js' });
  }

  function cleanup() {
    for (const t of timers) {
      clearTimeout(t);
    }
    timers.length = 0;
  }

  return {
    sandbox,
    document: doc,
    getEl,
    elements,
    docListeners,
    timers,
    localStorage,
    runApp,
    cleanup,
  };
}
