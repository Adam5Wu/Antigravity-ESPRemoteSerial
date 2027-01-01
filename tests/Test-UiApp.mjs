import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerOrderedTests } from '../shared/test/orderGuard.mjs';
import { createAppSandbox, makeElement } from './lib/app_harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');

registerOrderedTests(
  test,
  [
    {
      name: 'UI modules and styles.css contain storage tier telemetry, meta-warn failover, and unresponsive controls',
      fn: () => {
  const uiDir = join(REPO_ROOT, 'sidecars', 'monitor');
  const uiSources = [
    'app.js',
    join('ui', 'sort.js'),
    join('ui', 'logView.js'),
    join('ui', 'render.js'),
  ]
    .map((rel) => readFileSync(join(uiDir, rel), 'utf-8'))
    .join('\n');
  const stylesCss = readFileSync(join(uiDir, 'styles.css'), 'utf-8');
  const indexHtml = readFileSync(join(uiDir, 'index.html'), 'utf-8');

  assert.match(uiSources, /failed over\|unavailable/);
  assert.match(uiSources, /logStorage:\s*state\.liveBroker\.logStorage/);
  assert.match(uiSources, /' · RAM'/);
  assert.match(uiSources, /' · Disk'/);
  assert.equal(uiSources.includes("' · SSD'"), false);
  assert.equal(uiSources.includes("' · FILE'"), false);
  assert.match(uiSources, /state-unresponsive/);
  assert.match(uiSources, /'Unresponsive'/);
  assert.equal(/\bTARGETS_POLL_MS\b/.test(uiSources), false, 'Legacy 2.5s /api/targets polling must be removed');
  assert.match(stylesCss, /--state-color\b/);
  assert.match(stylesCss, /\.chip-dot\.streaming,\s*\.chip-dot\.unresponsive\s*\{[^}]*box-shadow:/);
  assert.match(stylesCss, /\.status-pill\.state-idle\s*\{[^}]*background:\s*var\(--agy-badge-bg\)/);
  assert.match(stylesCss, /\.chip-dot\.unresponsive\b/);
  assert.match(stylesCss, /\.status-pill\.state-unresponsive\b/);
  assert.equal(/Option 3|Option B|matches Antigravity-CachedRAMBuild/i.test(stylesCss), false);
  assert.equal(/\.chip-dot\.leased,\s*\.chip-dot\.paused\s*\{\s*background:/.test(stylesCss), false);
  assert.match(indexHtml, /class="[^"]*\bagy-confirm-btn\b/);
  assert.match(indexHtml, /class="[^"]*\bagy-confirm-progress\b/);
  assert.match(indexHtml, /class="[^"]*\bagy-confirm-label\b/);
  assert.match(indexHtml, /id="toast"\s+class="agy-toast"/);
  assert.equal(stylesCss.includes('--two-click-ms'), false);
      },
    },
    {
      name: 'app.js client sorter: IPv4 numeric octet order, group order, nickname asc/desc + tie-breaking, and antisymmetry',
      fn: async () => {
  const sample = [
    { targetKey: 'com12', isRemote: false, host: 'COM12', port: null, displayEndpoint: 'COM12', nickname: 'Board 2', active: true, uiAttached: true, configuredBaud: 74880 },
    { targetKey: 'com4', isRemote: false, host: 'COM4', port: null, displayEndpoint: 'COM4', nickname: 'Board 10', active: false, uiAttached: false, configuredBaud: 74880 },
    { targetKey: 'rfc2217://bench-10.local:3030', isRemote: true, host: 'bench-10.local', port: 3030, displayEndpoint: 'bench-10.local:3030', nickname: '', active: true, uiAttached: false, configuredBaud: 74880 },
    { targetKey: 'rfc2217://bench-2.local:3030', isRemote: true, host: 'bench-2.local', port: 3030, displayEndpoint: 'bench-2.local:3030', nickname: 'alpha', active: false, uiAttached: false, configuredBaud: 74880 },
    { targetKey: 'rfc2217://192.168.1.10:3030', isRemote: true, host: '192.168.1.10', port: 3030, displayEndpoint: '192.168.1.10:3030', nickname: 'Alpha', active: false, uiAttached: false, configuredBaud: 74880 },
    { targetKey: 'rfc2217://192.168.1.2:10000', isRemote: true, host: '192.168.1.2', port: 10000, displayEndpoint: '192.168.1.2:10000', nickname: '', active: true, uiAttached: true, configuredBaud: 74880 },
    { targetKey: 'rfc2217://192.168.1.2:3040', isRemote: true, host: '192.168.1.2', port: 3040, displayEndpoint: '192.168.1.2:3040', nickname: 'Board 1', active: false, uiAttached: false, configuredBaud: 74880 },
    { targetKey: 'rfc2217://192.168.1.2:3030', isRemote: true, host: '192.168.1.2', port: 3030, displayEndpoint: '192.168.1.2:3030', nickname: 'Board 1', active: true, uiAttached: false, configuredBaud: 74880 },
    { targetKey: 'rfc2217://10.0.0.2:3030', isRemote: true, host: '10.0.0.2', port: 3030, displayEndpoint: '10.0.0.2:3030', nickname: 'Zeta', active: false, uiAttached: false, configuredBaud: 74880 },
  ];

  const byDisplay = new Map(sample.map((t) => [t.displayEndpoint, t.targetKey]));
  let serverTargets = [...sample];
  let serverSortBy = 'endpoint';
  let serverSortDir = 'asc';

  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    if (urlPath === '/api/targets') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets: serverTargets,
          lastSelectedTargetKey: null,
          sortBy: serverSortBy,
          sortDir: serverSortDir,
        }),
      };
    }
    if (urlPath === '/api/targets/sort') {
      const body = JSON.parse(options.body || '{}');
      serverSortBy = body.sortBy;
      serverSortDir = body.sortDir;
      return { ok: true, status: 200, json: async () => ({ ok: true, sortBy: serverSortBy, sortDir: serverSortDir }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets: serverTargets }) };
  };

  const { getEl, runApp, cleanup } = createAppSandbox({ fetchImpl: mockFetch });
  const chipKeys = () =>
    getEl('target-strip').children.map((chip) => {
      const m = /(?:^|— )([^—]+?) @ /.exec(chip.title || '');
      assert.ok(m, `Could not extract displayEndpoint from chip title: ${chip.title}`);
      return byDisplay.get(m[1]);
    });

  try {
    runApp();
    await new Promise((r) => setTimeout(r, 20));

    // Endpoint ascending: IPv4 numeric (host then port) -> hostname natural -> COM natural
    const expectedEpAsc = [
      'rfc2217://10.0.0.2:3030',
      'rfc2217://192.168.1.2:3030',
      'rfc2217://192.168.1.2:3040',
      'rfc2217://192.168.1.2:10000',
      'rfc2217://192.168.1.10:3030',
      'rfc2217://bench-2.local:3030',
      'rfc2217://bench-10.local:3030',
      'com4',
      'com12',
    ];
    assert.deepEqual(chipKeys(), expectedEpAsc);

    // Endpoint descending: exact reverse
    await getEl('sort-dir-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipKeys(), [...expectedEpAsc].reverse());

    // Reset direction to asc, then switch to nickname ascending
    await getEl('sort-dir-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    getEl('sort-key-select').value = 'nickname';
    await getEl('sort-key-select').dispatch('change');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipKeys(), [
      'rfc2217://192.168.1.10:3030', // Alpha
      'rfc2217://bench-2.local:3030', // alpha (tie-break endpoint asc)
      'rfc2217://192.168.1.2:3030', // Board 1
      'rfc2217://192.168.1.2:3040', // Board 1
      'com12', // Board 2
      'com4', // Board 10
      'rfc2217://10.0.0.2:3030', // Zeta
      'rfc2217://192.168.1.2:10000', // unnamed
      'rfc2217://bench-10.local:3030', // unnamed
    ]);

    // Nickname descending: named reversed (ties still tie-break by endpoint asc), unnamed STILL last by endpoint asc
    await getEl('sort-dir-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipKeys(), [
      'rfc2217://10.0.0.2:3030', // Zeta
      'com4', // Board 10
      'com12', // Board 2
      'rfc2217://192.168.1.2:3030', // Board 1
      'rfc2217://192.168.1.2:3040', // Board 1
      'rfc2217://192.168.1.10:3030', // Alpha
      'rfc2217://bench-2.local:3030', // alpha
      'rfc2217://192.168.1.2:10000', // unnamed
      'rfc2217://bench-10.local:3030', // unnamed
    ]);

    // Antisymmetry check across all pairs under endpoint asc
    getEl('sort-key-select').value = 'endpoint';
    await getEl('sort-key-select').dispatch('change');
    await new Promise((r) => setTimeout(r, 10));
    await getEl('sort-dir-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));

    for (let i = 0; i < sample.length; i++) {
      for (let j = i + 1; j < sample.length; j++) {
        serverTargets = [sample[i], sample[j]];
        await getEl('refresh-btn').dispatch('click');
        await new Promise((r) => setTimeout(r, 2));
        const orderAB = chipKeys();

        serverTargets = [sample[j], sample[i]];
        await getEl('refresh-btn').dispatch('click');
        await new Promise((r) => setTimeout(r, 2));
        const orderBA = chipKeys();

        assert.deepEqual(orderAB, orderBA, `Client sorter must be antisymmetric for pair (${sample[i].targetKey}, ${sample[j].targetKey})`);
      }
    }
  } finally {
    cleanup();
  }
      },
    },
    {
      name: 'app.js recovers from stopped state on refreshTargets when external streaming or unresponsive broker starts',
      fn: async () => {
  const key = 'rfc2217://127.0.0.1:3030';

  let currentTargets = [
    {
      targetKey: key,
      portUrl: `${key}?ign_set_control`,
      displayEndpoint: '127.0.0.1:3030',
      configuredBaud: 74880,
      saved: true,
      active: true,
      broker: { pid: 1001, state: 'streaming', baud: 74880, watcherCount: 1, watchers: [], bytesRx: 128, linesLogged: 1, logStorage: 'disk', logFile: 'C:\\disk.log' },
    },
  ];

  let streamWaitResolve = null;
  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    if (urlPath === '/api/targets') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targets: currentTargets, lastSelectedTargetKey: key }) };
    }
    if (urlPath === '/api/connect') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets: currentTargets,
          snapshot: {
            targetKey: key,
            sessionId: 'sess-1',
            streamState: 'attached',
            stateSeq: 1,
            seq: 1,
            lines: [],
            broker: currentTargets[0].broker,
          },
        }),
      };
    }
    if (urlPath === '/api/stream') {
      return await new Promise((resolve) => {
        streamWaitResolve = resolve;
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 1, lines: [] }) });
          });
        }
      });
    }
    if (urlPath === '/api/action') {
      const body = JSON.parse(options.body || '{}');
      if (body.action === 'stop') {
        currentTargets = [{ ...currentTargets[0], active: false, broker: null }];
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true, state: 'stopped' }, targets: currentTargets }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets: currentTargets }) };
  };

  const { getEl, runApp, cleanup } = createAppSandbox({ fetchImpl: mockFetch });

  try {
    runApp();
    await new Promise((r) => setTimeout(r, 20));

    await getEl('btn-attach').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getEl('status-text').textContent, 'Streaming');

    await getEl('btn-stop').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getEl('status-text').textContent, 'Streaming');
    assert.equal(getEl('btn-stop').classList.contains('armed'), true);

    await new Promise((r) => setTimeout(r, 270));
    await getEl('btn-stop').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getEl('status-text').textContent, 'Idle');
    assert.equal(getEl('btn-attach').textContent, 'Start');
    assert.equal(getEl('btn-stop').disabled, true);
    assert.equal(getEl('telemetry-label').textContent, 'Saved');

    currentTargets = [
      {
        targetKey: key,
        portUrl: `${key}?ign_set_control`,
        displayEndpoint: '127.0.0.1:3030',
        configuredBaud: 74880,
        saved: true,
        active: true,
        broker: {
          pid: 5678,
          state: 'streaming',
          baud: 74880,
          watcherCount: 2,
          watchers: [],
          bytesRx: 2048,
          linesLogged: 5,
          logStorage: 'ramdisk',
          logFile: 'R:\\plugins\\serial-monitor\\logs\\a.log',
        },
      },
    ];
    await getEl('refresh-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(getEl('status-text').textContent, 'Running (Detached)');
    assert.equal(getEl('btn-attach').textContent, 'Attach');
    assert.equal(getEl('btn-attach').disabled, false);
    assert.equal(getEl('btn-stop').disabled, false);
    assert.equal(getEl('telemetry-label').textContent, '2w · 2.0 KB · RAM');

    await getEl('btn-attach').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(streamWaitResolve);
    currentTargets = [
      {
        targetKey: key,
        portUrl: `${key}?ign_set_control`,
        displayEndpoint: '127.0.0.1:3030',
        configuredBaud: 74880,
        saved: true,
        active: true,
        broker: {
          pid: 9999,
          state: 'unresponsive',
          unresponsive: true,
          baud: 74880,
          watcherCount: 0,
          watchers: [],
          bytesRx: 0,
          linesLogged: 0,
          logStorage: 'disk',
          logFile: 'C:\\disk.log',
        },
      },
    ];
    streamWaitResolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, streamState: 'stopped', stateSeq: 3, seq: 1, lines: [] }),
    });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(getEl('status-text').textContent, 'Unresponsive');
    assert.match(getEl('status-pill').className, /state-unresponsive/);
    assert.equal(getEl('btn-attach').textContent, 'Attach');
    assert.equal(getEl('btn-attach').disabled, true);
    assert.equal(getEl('btn-stop').disabled, false);
    assert.equal(getEl('telemetry-label').textContent, '0w · 0 B · Disk');
  } finally {
    cleanup();
  }
      },
    },
    {
      name: 'app.js preserves target chip order when attaching/switching and persists sort control changes',
      fn: async () => {
  const key1 = 'rfc2217://192.168.56.40:3030';
  const key2 = 'rfc2217://192.168.56.40:3040';

  const targets = [
    {
      targetKey: key1,
      portUrl: `${key1}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3030,
      displayEndpoint: '192.168.56.40:3030',
      configuredBaud: 74880,
      nickname: 'Zulu Board',
      saved: true,
      active: false,
      uiAttached: false,
      broker: null,
    },
    {
      targetKey: key2,
      portUrl: `${key2}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3040,
      displayEndpoint: '192.168.56.40:3040',
      configuredBaud: 74880,
      nickname: 'Alpha Board',
      saved: true,
      active: true,
      uiAttached: true,
      broker: { pid: 2002, state: 'streaming', baud: 74880, watcherCount: 1, watchers: [], bytesRx: 64, linesLogged: 1 },
    },
  ];

  const sortPosts = [];
  let serverSortBy = 'endpoint';
  let serverSortDir = 'asc';

  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    if (urlPath === '/api/targets') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets,
          lastSelectedTargetKey: key1,
          sortBy: serverSortBy,
          sortDir: serverSortDir,
        }),
      };
    }
    if (urlPath === '/api/targets/sort') {
      const body = JSON.parse(options.body || '{}');
      sortPosts.push(body);
      serverSortBy = body.sortBy;
      serverSortDir = body.sortDir;
      return { ok: true, status: 200, json: async () => ({ ok: true, sortBy: serverSortBy, sortDir: serverSortDir }) };
    }
    if (urlPath === '/api/stream') {
      return await new Promise((resolve) => {
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 1, lines: [] }) });
          });
        }
      });
    }
    if (urlPath === '/api/connect') {
      const body = JSON.parse(options.body || '{}');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets,
          snapshot: { targetKey: body.targetKey, sessionId: 's1', streamState: 'attached', stateSeq: 1, seq: 1, lines: [], broker: targets[1].broker },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets }) };
  };

  const { getEl, runApp, cleanup } = createAppSandbox({ fetchImpl: mockFetch });
  const chipTitles = () =>
    getEl('target-strip').children.map((chip) => chip.children.find((c) => c.className === 'chip-title')?.textContent);

  try {
    runApp();
    await new Promise((r) => setTimeout(r, 20));

    assert.deepEqual(chipTitles(), ['Zulu Board', 'Alpha Board']);
    assert.equal(getEl('sort-key-label').textContent, 'IP / Host');
    assert.equal(getEl('sort-dir-btn').textContent, '↑');

    await getEl('target-strip').children[1].dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipTitles(), ['Zulu Board', 'Alpha Board']);

    getEl('sort-key-select').value = 'nickname';
    await getEl('sort-key-select').dispatch('change');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipTitles(), ['Alpha Board', 'Zulu Board']);
    assert.equal(getEl('sort-key-label').textContent, 'Nickname');
    assert.deepEqual(sortPosts[0], { sortBy: 'nickname', sortDir: 'asc' });

    await getEl('sort-dir-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(chipTitles(), ['Zulu Board', 'Alpha Board']);
    assert.equal(getEl('sort-dir-btn').textContent, '↓');
    assert.deepEqual(sortPosts[1], { sortBy: 'nickname', sortDir: 'desc' });
  } finally {
    cleanup();
  }
      },
    },
    {
      name: 'app.js renders pinned tabs, unread counter pills (1..99, 99+), handles pin toggle, and detaches all on hide',
      fn: async () => {
  const key1 = 'rfc2217://192.168.56.40:3030';
  const key2 = 'rfc2217://192.168.56.40:3040';
  const key3 = 'rfc2217://192.168.56.40:3050';

  let targets = [
    {
      targetKey: key1,
      portUrl: `${key1}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3030,
      displayEndpoint: '192.168.56.40:3030',
      configuredBaud: 74880,
      nickname: 'Bench',
      saved: true,
      active: true,
      uiAttached: false,
      pinned: false,
      unreadCount: 0,
      broker: { pid: 1001, state: 'streaming', baud: 74880, watcherCount: 1, watchers: [], bytesRx: 10, linesLogged: 1 },
    },
    {
      targetKey: key2,
      portUrl: `${key2}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3040,
      displayEndpoint: '192.168.56.40:3040',
      configuredBaud: 74880,
      nickname: 'Living',
      saved: true,
      active: true,
      uiAttached: false,
      pinned: false,
      unreadCount: 42,
      broker: { pid: 1002, state: 'streaming', baud: 74880, watcherCount: 1, watchers: [], bytesRx: 20, linesLogged: 42 },
    },
    {
      targetKey: key3,
      portUrl: `${key3}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3050,
      displayEndpoint: '192.168.56.40:3050',
      configuredBaud: 74880,
      nickname: 'Kitchen',
      saved: true,
      active: true,
      uiAttached: true,
      pinned: true,
      unreadCount: 120,
      broker: { pid: 1003, state: 'reconnecting', baud: 74880, watcherCount: 1, watchers: [], bytesRx: 30, linesLogged: 120 },
    },
  ];

  const pinPosts = [];
  const detachPosts = [];
  const actionPosts = [];

  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    if (urlPath === '/api/targets') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targets, lastSelectedTargetKey: key1 }) };
    }
    if (urlPath === '/api/pin') {
      const body = JSON.parse(options.body || '{}');
      pinPosts.push(body);
      targets = targets.map((t) =>
        t.targetKey === body.targetKey
          ? { ...t, pinned: body.pinned, unreadCount: body.pinned ? t.unreadCount : 0 }
          : t
      );
      return { ok: true, status: 200, json: async () => ({ ok: true, pinned: body.pinned, attached: true, targets, snapshot: null }) };
    }
    if (urlPath === '/api/connect') {
      const body = JSON.parse(options.body || '{}');
      const prevUnread = targets.find((t) => t.targetKey === body.targetKey)?.unreadCount || 0;
      targets = targets.map((t) => (t.targetKey === body.targetKey ? { ...t, unreadCount: 0 } : t));
      const snapLines =
        body.targetKey === key3
          ? [
              { seq: 1, fullTs: '', ts: '00:00:01.000', kind: 'device', text: 'older line' },
              { seq: 2, fullTs: '', ts: '00:00:02.000', kind: 'device', text: 'first unread' },
              { seq: 3, fullTs: '', ts: '00:00:03.000', kind: 'device', text: 'second unread' },
            ]
          : [];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets,
          snapshot: {
            targetKey: body.targetKey,
            sessionId: `s_${body.targetKey}`,
            streamState: 'attached',
            stateSeq: 1,
            seq: snapLines.length,
            unreadCount: prevUnread,
            unreadStartSeq: body.targetKey === key3 ? 2 : null,
            lines: snapLines,
            broker: targets[1].broker,
          },
        }),
      };
    }
    if (urlPath === '/api/detach') {
      const body = JSON.parse(options.body || '{}');
      detachPosts.push(body);
      if (!body.targetKey) {
        targets = targets.map((t) => ({ ...t, pinned: false, uiAttached: false, unreadCount: 0 }));
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, targets }) };
    }
    if (urlPath === '/api/action') {
      const body = JSON.parse(options.body || '{}');
      actionPosts.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true }, targets }) };
    }
    if (urlPath === '/api/stream') {
      return await new Promise((resolve) => {
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 1, lines: [] }) });
          });
        }
      });
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets }) };
  };

  const { getEl, document: doc, docListeners, runApp, cleanup } = createAppSandbox({
    fetchImpl: mockFetch,
    autoHideDelayMs: 15,
  });

  try {
    runApp();
    await new Promise((r) => setTimeout(r, 25));

    const chips = () => getEl('target-strip').children;
    const findPill = (chip) => chip.children.find((c) => String(c.className).includes('chip-unread-pill'));
    const findStatusBtn = (chip) => chip.children.find((c) => String(c.className).includes('chip-status'));

    assert.equal(chips()[0].classList.contains('pinned'), false);
    assert.equal(findPill(chips()[0]), undefined);
    assert.equal(findStatusBtn(chips()[0]).title, 'Pin to persist connection');
    const pinSvg = findStatusBtn(chips()[0]).children.find((c) => String(c.tagName).toLowerCase() === 'svg');
    assert.ok(pinSvg, 'chip-status must render a DOM <svg> pin icon');
    assert.equal(pinSvg.namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(pinSvg.getAttribute('class'), 'chip-pin-svg');
    const pinPath = pinSvg.children.find((c) => String(c.tagName).toLowerCase() === 'path');
    assert.ok(pinPath && pinPath.namespaceURI === 'http://www.w3.org/2000/svg');
    assert.ok(pinPath.getAttribute('d'));

    assert.equal(chips()[1].classList.contains('pinned'), false);
    const pillLiving = findPill(chips()[1]);
    assert.ok(pillLiving);
    assert.equal(pillLiving.textContent, '42');
    assert.match(pillLiving.className, /\bstreaming\b/);
    assert.match(chips()[1].title, /42 new messages/);

    assert.equal(chips()[2].classList.contains('pinned'), true);
    assert.equal(findStatusBtn(chips()[2]).title, 'Click to unpin');
    const pillKitchen = findPill(chips()[2]);
    assert.ok(pillKitchen);
    assert.equal(pillKitchen.textContent, '99+');
    assert.match(pillKitchen.className, /\breconnecting\b/);
    assert.match(chips()[2].title, /120 new messages/);

    await findStatusBtn(chips()[0]).dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pinPosts[0].targetKey, key1);
    assert.equal(pinPosts[0].pinned, true);
    assert.equal(pinPosts[0].activeView, true);
    assert.equal(chips()[0].classList.contains('pinned'), true);

    await findStatusBtn(chips()[2]).dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pinPosts[1].targetKey, key3);
    assert.equal(pinPosts[1].pinned, false);
    assert.equal(pinPosts[1].activeView, false);

    targets[2] = { ...targets[2], unreadCount: 120 };
    await chips()[2].dispatch('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(findPill(chips()[2]), undefined);
    const vpChildren = getEl('log-viewport').children;
    const divIdx = vpChildren.findIndex((c) => String(c.className).includes('unread-divider'));
    assert.equal(divIdx, 1);

    await getEl('btn-stop').dispatch('click');
    assert.equal(getEl('btn-stop').classList.contains('armed'), true);
    assert.equal(getEl('btn-stop-label').textContent, 'Confirm');
    await getEl('btn-stop').dispatch('click');
    assert.equal(actionPosts.length, 0);
    await chips()[0].dispatch('click');
    assert.equal(getEl('btn-stop').classList.contains('armed'), false);
    assert.equal(getEl('btn-stop-label').textContent, 'Stop');

    doc.visibilityState = 'hidden';
    for (const fn of docListeners.get('visibilitychange') || []) fn();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(detachPosts.length, 1);
    assert.ok(detachPosts[0].clientId);
    assert.equal(detachPosts[0].targetKey, undefined);
  } finally {
    cleanup();
  }
      },
    },
    {
      name: 'app.js unresponsive chip detach, togglePinTarget race, closure clientId on save/delete, and 2-click control independence',
      fn: async () => {
  const keyOk = 'rfc2217://192.168.56.40:3030';
  const keyUnresp = 'rfc2217://192.168.56.40:3040';
  const keyRace = 'rfc2217://192.168.56.40:3050';

  const targets = [
    {
      targetKey: keyOk,
      portUrl: `${keyOk}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3030,
      displayEndpoint: '192.168.56.40:3030',
      configuredBaud: 74880,
      nickname: 'Healthy',
      saved: true,
      active: true,
      pinned: true,
      uiAttached: true,
      broker: { pid: 101, state: 'streaming', unresponsive: false, baud: 74880, watcherCount: 1, watchers: [], bytesRx: 10, linesLogged: 1, logStorage: 'disk', logFile: 'C:\\a.log' },
    },
    {
      targetKey: keyUnresp,
      portUrl: `${keyUnresp}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3040,
      displayEndpoint: '192.168.56.40:3040',
      configuredBaud: 74880,
      nickname: 'Wedged',
      saved: true,
      active: true,
      pinned: false,
      uiAttached: false,
      broker: { pid: 102, state: 'unresponsive', unresponsive: true, baud: 74880, watcherCount: 0, watchers: [], bytesRx: 0, linesLogged: 0, logStorage: 'disk', logFile: 'C:\\b.log' },
    },
    {
      targetKey: keyRace,
      portUrl: `${keyRace}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3050,
      displayEndpoint: '192.168.56.40:3050',
      configuredBaud: 74880,
      nickname: 'Race',
      saved: true,
      active: true,
      pinned: false,
      uiAttached: false,
      broker: { pid: 103, state: 'streaming', unresponsive: false, baud: 74880, watcherCount: 1, watchers: [], bytesRx: 20, linesLogged: 2, logStorage: 'disk', logFile: 'C:\\c.log' },
    },
  ];

  const calls = [];
  let resolvePinRace = null;
  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ urlPath, body });
    if (urlPath === '/api/targets') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targets, lastSelectedTargetKey: keyOk }) };
    }
    if (urlPath === '/api/connect') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets,
          snapshot: {
            targetKey: body.targetKey,
            sessionId: `sess_${body.targetKey}`,
            streamState: 'attached',
            stateSeq: 1,
            seq: 1,
            lines: [{ seq: 1, fullTs: '', ts: '00:00:01.000', kind: 'device', text: `from ${body.targetKey}` }],
            broker: targets[0].broker,
          },
        }),
      };
    }
    if (urlPath === '/api/pin') {
      return await new Promise((resolve) => {
        resolvePinRace = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              pinned: true,
              attached: true,
              targets,
              snapshot: {
                targetKey: body.targetKey,
                sessionId: 'sess_stale_pin',
                streamState: 'attached',
                stateSeq: 1,
                seq: 1,
                lines: [{ seq: 1, fullTs: '', ts: '00:00:09.000', kind: 'device', text: 'STALE_PIN_LINE' }],
                broker: targets[2].broker,
              },
            }),
          });
      });
    }
    if (urlPath === '/api/stream') {
      return await new Promise((resolve) => {
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 1, lines: [] }) });
          });
        }
      });
    }
    if (urlPath === '/api/targets/save') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targetKey: keyOk, targets }) };
    }
    if (urlPath === '/api/targets/delete') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targets }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets }) };
  };

  const { sandbox, getEl, runApp, cleanup } = createAppSandbox({ fetchImpl: mockFetch });
  let hooks = null;
  sandbox.window.__testHooks = (h) => {
    hooks = h;
  };

  try {
    runApp();
    await new Promise((r) => setTimeout(r, 20));

    await getEl('btn-attach').dispatch('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getEl('status-text').textContent, 'Streaming');
    assert.ok(getEl('log-viewport').children.some((c) => c.children?.some((s) => s.textContent?.includes(keyOk))));

    const chips = () => getEl('target-strip').children;
    const connectCountBefore = calls.filter((c) => c.urlPath === '/api/connect').length;
    await chips()[1].dispatch('click');
    await new Promise((r) => setTimeout(r, 20));

    const connectCountAfter = calls.filter((c) => c.urlPath === '/api/connect').length;
    assert.equal(connectCountAfter, connectCountBefore);
    const detachCall = calls.find((c) => c.urlPath === '/api/detach');
    assert.ok(detachCall);
    assert.equal(detachCall.body.keepPinned, true);
    assert.equal(detachCall.body.targetKey, undefined);
    assert.equal(getEl('btn-stop').disabled, false);
    assert.equal(getEl('btn-attach').disabled, true);
    assert.equal(getEl('status-text').textContent, 'Unresponsive');
    assert.match(getEl('toast').textContent, /unresponsive/i);
    assert.equal(getEl('toast').classList.contains('visible'), true);
    assert.equal(getEl('toast').getAttribute('aria-hidden'), 'false');
    assert.equal(getEl('log-viewport').children.some((c) => String(c.className).includes('log-line')), false);

    await chips()[2].dispatch('click');
    await new Promise((r) => setTimeout(r, 20));
    const pinBtnRace = chips()[2].children.find((c) => String(c.className).includes('chip-status'));
    await getEl('btn-attach').dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    const pinPromise = pinBtnRace.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(resolvePinRace);
    await chips()[1].dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    resolvePinRace();
    await pinPromise;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(getEl('status-text').textContent, 'Unresponsive');
    assert.equal(
      getEl('log-viewport').children.some((c) => c.children?.some((s) => s.textContent?.includes('STALE_PIN_LINE'))),
      false
    );

    getEl('cfg-host').value = '192.168.56.40';
    getEl('cfg-port').value = '3030';
    getEl('edit-prev-key').value = keyOk;
    await getEl('cfg-save-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    const saveCall = calls.find((c) => c.urlPath === '/api/targets/save');
    assert.ok(saveCall?.body?.clientId);

    getEl('edit-prev-key').value = keyOk;
    await getEl('cfg-delete-btn').dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    const delCall = calls.find((c) => c.urlPath === '/api/targets/delete');
    assert.ok(delCall?.body?.clientId);

    assert.ok(hooks?.armManager && hooks?.registerTwoClickControl);
    const btnA = makeElement({ tagName: 'button', id: 'btn-a' });
    const lblA = makeElement({ tagName: 'span', id: 'lbl-a' });
    lblA.textContent = 'StopA';
    const btnB = makeElement({ tagName: 'button', id: 'btn-b' });
    const lblB = makeElement({ tagName: 'span', id: 'lbl-b' });
    lblB.textContent = 'StopB';

    const ctrlA = hooks.registerTwoClickControl({
      id: 'a',
      btn: btnA,
      labelEl: lblA,
      idleLabel: 'StopA',
      armedLabel: 'ConfirmA',
      idleAria: 'Stop A',
      armedAria: 'Confirm A',
    });
    const ctrlB = hooks.registerTwoClickControl({
      id: 'b',
      btn: btnB,
      labelEl: lblB,
      idleLabel: 'StopB',
      armedLabel: 'ConfirmB',
      idleAria: 'Stop B',
      armedAria: 'Confirm B',
    });

    ctrlA.handleClick('k1', () => {});
    assert.equal(ctrlA.armed, true);
    assert.equal(btnA.classList.contains('armed'), true);
    assert.equal(btnA.style.getPropertyValue('--agy-arm-ms'), '1500ms');
    assert.equal(lblA.textContent, 'ConfirmA');
    assert.equal(ctrlB.armed, false);
    assert.equal(lblB.textContent, 'StopB');

    ctrlB.handleClick('k2', () => {});
    assert.equal(ctrlA.armed, false);
    assert.equal(btnA.classList.contains('armed'), false);
    assert.equal(lblA.textContent, 'StopA');
    assert.equal(ctrlB.armed, true);
    assert.equal(btnB.classList.contains('armed'), true);
    assert.equal(lblB.textContent, 'ConfirmB');

    hooks.disarmAllTwoClick();
    assert.equal(ctrlA.armed, false);
    assert.equal(ctrlB.armed, false);
    assert.equal(btnB.classList.contains('armed'), false);
    assert.equal(lblB.textContent, 'StopB');

    // Empty-key disarm cancels the pending arm timer cleanly
    let emptyDisarmed = 0;
    let emptyConfirmed = 0;
    const btnEmpty = makeElement({ tagName: 'button', id: 'btn-empty' });
    const lblEmpty = makeElement({ tagName: 'span', id: 'lbl-empty' });
    lblEmpty.textContent = 'StopE';
    const ctrlEmpty = hooks.registerTwoClickControl({
      id: 'empty',
      btn: btnEmpty,
      labelEl: lblEmpty,
      idleLabel: 'StopE',
      armedLabel: 'ConfirmE',
      idleAria: 'Stop E',
      armedAria: 'Confirm E',
      onDisarm: () => {
        emptyDisarmed += 1;
      },
    });
    ctrlEmpty.handleClick('', () => {
      emptyConfirmed += 1;
    });
    assert.equal(ctrlEmpty.armed, true);
    assert.equal(ctrlEmpty.armedKey, '');
    ctrlEmpty.disarm();
    assert.equal(ctrlEmpty.armed, false);
    assert.equal(emptyDisarmed, 1);
    assert.equal(emptyConfirmed, 0);
    // Wait briefly to confirm no delayed auto-disarm or confirm fires after empty-key disarm
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(emptyDisarmed, 1);
    assert.equal(emptyConfirmed, 0);
  } finally {
    cleanup();
  }
      },
    },
    {
      name: 'Phase 3: incremental filterMatchCount/filterTotalPool, MAX_CLIENT_LINES eviction, scrolledUnreadCount, and applyAttachedSnapshot',
      fn: async () => {
  const key = 'rfc2217://192.168.56.40:3030';
  const targets = [
    {
      targetKey: key,
      portUrl: `${key}?ign_set_control`,
      isRemote: true,
      host: '192.168.56.40',
      port: 3030,
      displayEndpoint: '192.168.56.40:3030',
      configuredBaud: 74880,
      nickname: 'Board',
      saved: true,
      active: true,
      pinned: false,
      uiAttached: false,
      broker: { pid: 101, state: 'streaming', unresponsive: false, baud: 74880, watcherCount: 1, watchers: [], bytesRx: 10, linesLogged: 1, logStorage: 'disk', logFile: 'C:\\a.log' },
    },
  ];

  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    if (urlPath === '/api/targets') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targets, lastSelectedTargetKey: key }) };
    }
    if (urlPath === '/api/stream') {
      return await new Promise((resolve) => {
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 1, lines: [] }) });
          });
        }
      });
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets }) };
  };

  const { sandbox, getEl, runApp, cleanup } = createAppSandbox({ fetchImpl: mockFetch });
  let hooks = null;
  sandbox.window.__testHooks = (h) => {
    hooks = h;
  };

  try {
    runApp();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(hooks?.state && hooks?.enqueueLines && hooks?.applyAttachedSnapshot);

    // 1. applyAttachedSnapshot sets divider, attached state, lines, and renders
    hooks.applyAttachedSnapshot(
      {
        targets,
        snapshot: {
          targetKey: key,
          sessionId: 'snap-1',
          streamState: 'attached',
          stateSeq: 1,
          seq: 3,
          unreadCount: 1,
          unreadStartSeq: 3,
          lines: [
            { seq: 1, fullTs: '', ts: '00:00:01.000', kind: 'device', text: 'boot ok' },
            { seq: 2, fullTs: '', ts: '00:00:02.000', kind: 'device', text: 'ERROR: sensor fail' },
            { seq: 3, fullTs: '', ts: '00:00:03.000', kind: 'device', text: 'heartbeat' },
          ],
          broker: targets[0].broker,
        },
      },
      { resetLogs: true }
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hooks.state.attached, true);
    assert.equal(hooks.state.lines.length, 3);
    assert.equal(hooks.state.scrolledUnreadCount, 0);

    // 2. scrolledUnreadCount increments when scrolled up and lines flush, then resets at bottom
    const vp = getEl('log-viewport');
    vp.scrollHeight = 1000;
    vp.clientHeight = 200;
    vp.scrollTop = 100;
    await vp.dispatch('scroll');
    assert.equal(hooks.state.following, false);

    hooks.enqueueLines([
      { seq: 4, fullTs: '', ts: '00:00:04.000', kind: 'device', text: 'ERROR: timeout' },
      { seq: 5, fullTs: '', ts: '00:00:05.000', kind: 'device', text: 'ok' },
    ]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hooks.state.scrolledUnreadCount, 2);
    assert.match(getEl('follow-pill').textContent, /2 new/);

    vp.scrollTop = 800;
    await vp.dispatch('scroll');
    assert.equal(hooks.state.scrolledUnreadCount, 0);

    // 3. Incremental filter counter matches full scan across filter input, push, clearedUpToSeq, and MAX_CLIENT_LINES eviction
    getEl('filter-input').value = 'ERROR';
    await getEl('filter-input').dispatch('input');
    assert.equal(hooks.state.filterTotalPool, 5);
    assert.equal(hooks.state.filterMatchCount, 2);
    assert.equal(getEl('filter-count').textContent, '2/5');

    // Push additional lines while filter is active
    hooks.enqueueLines([
      { seq: 6, fullTs: '', ts: '00:00:06.000', kind: 'device', text: 'ERROR: crc' },
      { seq: 7, fullTs: '', ts: '00:00:07.000', kind: 'device', text: 'idle' },
    ]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hooks.state.filterTotalPool, 7);
    assert.equal(hooks.state.filterMatchCount, 3);
    assert.equal(getEl('filter-count').textContent, '3/7');

    // Clear up to seq 7 -> pool/matches reset to 0/0; subsequent push increments cleanly
    hooks.state.sinceSeq = 7;
    await getEl('btn-clear').dispatch('click');
    assert.equal(hooks.state.filterTotalPool, 0);
    assert.equal(hooks.state.filterMatchCount, 0);
    assert.equal(getEl('filter-count').textContent, '0/0');

    hooks.enqueueLines([
      { seq: 8, fullTs: '', ts: '00:00:08.000', kind: 'device', text: 'ERROR: after clear' },
    ]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hooks.state.filterTotalPool, 1);
    assert.equal(hooks.state.filterMatchCount, 1);

    // Push 5005 lines to trigger MAX_CLIENT_LINES (5000) eviction -> counts must match exact full scan
    const bulk = [];
    for (let i = 9; i <= 5013; i++) {
      bulk.push({
        seq: i,
        fullTs: '',
        ts: '00:00:09.000',
        kind: 'device',
        text: i % 3 === 0 ? `ERROR line ${i}` : `normal line ${i}`,
      });
    }
    hooks.enqueueLines(bulk);
    await new Promise((r) => setTimeout(r, 15));

    const expectedPool = hooks.state.lines.filter((e) => e.seq > hooks.state.clearedUpToSeq).length;
    const expectedMatches = hooks.state.lines.filter(
      (e) => e.seq > hooks.state.clearedUpToSeq && e.plainText.includes('ERROR')
    ).length;
    assert.equal(expectedPool, 5000);
    assert.equal(hooks.state.filterTotalPool, expectedPool);
    assert.equal(hooks.state.filterMatchCount, expectedMatches);
    assert.equal(getEl('filter-count').textContent, `${expectedMatches}/${expectedPool}`);
  } finally {
    cleanup();
  }
      },
    },
    {
      name: 'UI uses POST for /api/targets and /api/stream and folds targets updates from /api/stream',
      fn: async () => {
  const key = 'rfc2217://192.168.56.40:3030';
  const baseTarget = {
    targetKey: key,
    portUrl: `${key}?ign_set_control`,
    isRemote: true,
    host: '192.168.56.40',
    port: 3030,
    displayEndpoint: '192.168.56.40:3030',
    configuredBaud: 74880,
    nickname: 'Initial',
    saved: true,
    active: true,
    pinned: false,
    uiAttached: false,
    unreadCount: 0,
    broker: { pid: 101, state: 'streaming', unresponsive: false, baud: 74880, watcherCount: 1, watchers: [], bytesRx: 1, linesLogged: 1, logStorage: 'disk', logFile: 'C:\\a.log' },
  };
  const updatedTarget = { ...baseTarget, nickname: 'FromStream' };

  const requests = [];
  let streamTurn = 0;

  const mockFetch = async (path, options = {}) => {
    const urlPath = String(path).split('?')[0];
    const method = String(options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ urlPath, method, body });

    if (urlPath === '/api/targets') {
      return { ok: true, status: 200, json: async () => ({ ok: true, targets: [baseTarget], lastSelectedTargetKey: key }) };
    }
    if (urlPath === '/api/connect') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          targets: [{ ...baseTarget, uiAttached: true }],
          snapshot: { targetKey: key, sessionId: 's1', streamState: 'attached', stateSeq: 1, seq: 1, lines: [], broker: baseTarget.broker },
        }),
      };
    }
    if (urlPath === '/api/stream') {
      streamTurn += 1;
      if (streamTurn === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            streamState: 'attached',
            stateSeq: 1,
            seq: 2,
            lines: [{ seq: 2, fullTs: '', ts: '00:00:02.000', kind: 'device', text: 'streamed-target-sync' }],
            targets: [{ ...updatedTarget, uiAttached: true }],
            broker: updatedTarget.broker,
          }),
        };
      }
      return await new Promise((resolve) => {
        if (options.signal) {
          options.signal.addEventListener('abort', () => {
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, streamState: 'detached', stateSeq: 2, seq: 2, lines: [] }) });
          });
        }
      });
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, targets: [updatedTarget] }) };
  };

  const { getEl, runApp, cleanup } = createAppSandbox({ fetchImpl: mockFetch });
  try {
    runApp();
    await new Promise((r) => setTimeout(r, 30));
    await getEl('btn-attach').dispatch('click');
    await new Promise((r) => setTimeout(r, 40));

    const targetsReq = requests.find((r) => r.urlPath === '/api/targets');
    assert.ok(targetsReq);
    assert.equal(targetsReq.method, 'POST');
    assert.ok(targetsReq.body && targetsReq.body.clientId);

    const streamReq = requests.find((r) => r.urlPath === '/api/stream');
    assert.ok(streamReq);
    assert.equal(streamReq.method, 'POST');
    assert.equal(streamReq.body.targetKey, key);

    const firstChip = getEl('target-strip').children[0];
    assert.ok(firstChip);
    const chipTitle = firstChip.children.find((c) => String(c.className).includes('chip-title'));
    assert.equal(chipTitle?.textContent, 'FromStream');
  } finally {
    cleanup();
  }
      },
    },
  ],
  { salt: 'esp-ui-app' }
);
