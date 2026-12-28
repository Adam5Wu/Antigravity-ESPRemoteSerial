/**
 * Multi-client stream lifecycle, pin/unread cursor management, TTL eviction, and broker actions.
 */

import { execFile } from 'node:child_process';
import { ensureBroker, findActiveBroker, indexActiveBrokersByKey, sendCtrlRequest } from './brokerIpc.mjs';
import { buildCliChildEnv, discoverPythonExecutable, resolveBrokerPaths } from './paths.mjs';
import {
  CLIENT_LEASE_TTL_MS,
  DEFAULT_ACK_TIMEOUT_MS,
  StreamSession,
  serializeBrokerInfo,
} from './session.mjs';
import { DEFAULT_BAUD, canonicalTargetKey } from './targets.mjs';

const DEFAULT_KNOWN_CLIENT_TTL_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 2_500;

const ACTION_SPECS = {
  reboot: {
    buildPayload: () => ({ cmd: 'reboot', capture: 0 }),
    timeoutMs: 8000,
    defaultError: 'Hardware RTS reboot failed',
  },
  mark: {
    buildPayload: (params) => ({
      cmd: 'mark',
      label: String(params.label || 'checkpoint').trim().slice(0, 80) || 'checkpoint',
    }),
    timeoutMs: 5000,
    defaultError: 'Failed to insert log mark',
  },
  pause: {
    buildPayload: (params) => ({
      cmd: 'pause',
      timeout: Number(params.timeout) > 0 ? Number(params.timeout) : 300,
      reason: 'serial-ui',
    }),
    timeoutMs: 5000,
    defaultError: 'Failed to pause serial monitor',
  },
  resume: {
    buildPayload: (params) => ({
      cmd: 'resume',
      reason: 'serial-ui',
      reset: Boolean(params.reset),
    }),
    timeoutMs: 5000,
    defaultError: 'Failed to resume serial monitor',
  },
};

export class BrokerStreamManager {
  constructor({
    clientLeaseTtlMs = CLIENT_LEASE_TTL_MS,
    knownClientTtlMs = DEFAULT_KNOWN_CLIENT_TTL_MS,
    ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
  } = {}) {
    this.sessions = new Map(); // targetKey -> StreamSession
    this.knownClients = new Set(); // clientId
    this._baselinedClients = new Set(); // clientIds that completed initial syncClientReadBaselines
    this.clientReadState = new Map(); // clientId -> Map<targetKey, { brokerPid, seenLinesLogged, seenSessionId, seenDeviceCount, seenSeq }>
    this.clientLastSeen = new Map(); // clientId -> timestampMs
    this.clientLeaseTtlMs = clientLeaseTtlMs;
    this.knownClientTtlMs = knownClientTtlMs;
    this.ackTimeoutMs = ackTimeoutMs;
    this._sweepTimer = setInterval(() => this._sweepIdleSessions(), SWEEP_INTERVAL_MS);
    this._sweepTimer.unref?.();
  }

  markClientSeen(clientId, now = Date.now()) {
    if (!clientId) return;
    this.knownClients.add(clientId);
    this.clientLastSeen.set(clientId, now);
  }

  _markClientSeen(clientId, now = Date.now()) {
    this.markClientSeen(clientId, now);
  }

  _getReadCursor(clientId, targetKey) {
    if (!clientId) return null;
    const map = this.clientReadState.get(clientId);
    return map ? map.get(targetKey) || null : null;
  }

  _setReadCursor(clientId, targetKey, cursor) {
    if (!clientId) return;
    let map = this.clientReadState.get(clientId);
    if (!map) {
      map = new Map();
      this.clientReadState.set(clientId, map);
    }
    map.set(targetKey, cursor);
  }

  async _queryBrokerLinesLogged(broker, timeoutMs = 250) {
    const fallback = Number(broker?.lines_logged ?? 0);
    if (!broker?.ctrl_host || !broker?.ctrl_port || broker?.unresponsive || broker?.state === 'unresponsive') {
      return fallback;
    }
    try {
      const resp = await sendCtrlRequest(broker.ctrl_host, Number(broker.ctrl_port), { cmd: 'ping' }, timeoutMs);
      if (resp?.ok && typeof resp.lines_logged === 'number') {
        return resp.lines_logged;
      }
    } catch {
      // Fall back to cached brokerInfo.lines_logged
    }
    return fallback;
  }

  _findUnreadStartSeq(lines, unreadCount, prevSeenSeq = null) {
    if (unreadCount <= 0 || !Array.isArray(lines) || lines.length === 0) {
      return null;
    }
    if (prevSeenSeq !== null && prevSeenSeq !== undefined) {
      let firstDeviceSeq = null;
      for (const entry of lines) {
        if (entry?.kind === 'device') {
          if (firstDeviceSeq === null) firstDeviceSeq = entry.seq;
          if (entry.seq > prevSeenSeq) {
            return entry.seq;
          }
        }
      }
      if (lines[0].seq > prevSeenSeq) {
        return firstDeviceSeq;
      }
      return null;
    }
    let count = 0;
    let earliestDeviceSeq = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = lines[i];
      if (entry?.kind === 'device') {
        earliestDeviceSeq = entry.seq;
        count++;
        if (count >= unreadCount) {
          return entry.seq;
        }
      }
    }
    return earliestDeviceSeq;
  }

  async _settleInitialTailReplay(session, expectLines = false) {
    if (session.state === 'connecting') {
      await session.waitForUpdate({ sinceSeq: 0, sinceStateSeq: session.stateSeq, waitMs: 350 });
    }
    if (!expectLines) return;
    const deadline = Date.now() + 250;
    let lastSeq = session.seq;
    while (Date.now() < deadline && session._inReplay) {
      const remaining = Math.min(30, deadline - Date.now());
      if (remaining <= 0) break;
      await session.waitForUpdate({ sinceSeq: lastSeq, sinceStateSeq: session.stateSeq, waitMs: remaining });
      if (!session._inReplay) break;
      if (session.seq === lastSeq) {
        if (session.seq > 0) break;
      } else {
        lastSeq = session.seq;
      }
    }
  }

  syncClientReadBaselines(clientId, activeBrokers) {
    if (!clientId || !Array.isArray(activeBrokers)) return;
    const brokerByKey = indexActiveBrokersByKey(activeBrokers);

    const isFirstSync = !this._baselinedClients.has(clientId);
    this._baselinedClients.add(clientId);
    this.markClientSeen(clientId);

    for (const [key, b] of brokerByKey.entries()) {
      const session = this.sessions.get(key);
      const entry =
        session && !session._closed && session.state !== 'stopped' ? session.clients.get(clientId) : null;
      const linesLogged = Number(b.lines_logged ?? 0);
      if (entry?.activeView) {
        this._setReadCursor(clientId, key, {
          brokerPid: b.pid ?? null,
          seenLinesLogged: linesLogged,
          seenSessionId: session.sessionId,
          seenDeviceCount: session.deviceLineCount,
          seenSeq: session.seq,
        });
      } else {
        const cur = this._getReadCursor(clientId, key);
        if (!cur || cur.brokerPid !== (b.pid ?? null)) {
          this._setReadCursor(clientId, key, {
            brokerPid: b.pid ?? null,
            seenLinesLogged: isFirstSync ? linesLogged : 0,
            seenSessionId: null,
            seenDeviceCount: null,
            seenSeq: null,
          });
        }
      }
    }

    const clientMap = this.clientReadState.get(clientId);
    if (clientMap) {
      for (const key of Array.from(clientMap.keys())) {
        if (!brokerByKey.has(key)) {
          clientMap.delete(key);
        }
      }
    }
  }

  _sweepIdleSessions(now = Date.now()) {
    const activeClientIds = new Set();
    for (const [key, session] of this.sessions.entries()) {
      const remaining = session.pruneExpiredClients(now, this.clientLeaseTtlMs);
      if (remaining === 0) {
        session.destroy();
        this.sessions.delete(key);
      } else {
        for (const cid of session.clients.keys()) {
          activeClientIds.add(cid);
        }
      }
    }
    for (const cid of Array.from(this.knownClients)) {
      if (activeClientIds.has(cid)) continue;
      const lastSeen = this.clientLastSeen.get(cid) ?? 0;
      if (now - lastSeen > this.knownClientTtlMs) {
        this.knownClients.delete(cid);
        this._baselinedClients.delete(cid);
        this.clientReadState.delete(cid);
        this.clientLastSeen.delete(cid);
      }
    }
  }

  getAttachedTargetKeys() {
    const out = new Set();
    for (const [key, session] of this.sessions.entries()) {
      if (!session._closed && session.state !== 'stopped') {
        out.add(key);
      }
    }
    return out;
  }

  syncActiveBrokers(activeBrokers) {
    if (!Array.isArray(activeBrokers)) return;
    const byKey = indexActiveBrokersByKey(activeBrokers);
    for (const [key, session] of this.sessions.entries()) {
      if (session._closed || session.state === 'stopped') continue;
      const latest = byKey.get(key);
      if (latest) {
        session.applyBrokerInfo(latest);
      }
    }
  }

  touchClientPresence(clientId) {
    if (!clientId) return;
    const now = Date.now();
    this.markClientSeen(clientId, now);
    for (const session of this.sessions.values()) {
      session.refreshClientTimestamp(clientId, now);
    }
  }

  getClientTargetStatus(targetKey, clientId = null, activeBroker = null) {
    const key = canonicalTargetKey(targetKey);
    const session = this.sessions.get(key);
    const hasLiveSession = Boolean(session && !session._closed && session.state !== 'stopped');
    const cursor = clientId ? this._getReadCursor(clientId, key) : null;
    const brokerDelta =
      activeBroker && cursor && cursor.brokerPid === (activeBroker.pid ?? null)
        ? Math.max(0, Number(activeBroker.lines_logged ?? 0) - cursor.seenLinesLogged)
        : 0;

    if (hasLiveSession && clientId) {
      const meta = session.getClientMeta(clientId);
      if (meta) {
        return {
          ...meta,
          unreadCount: meta.activeView ? 0 : meta.unreadCount,
        };
      }
    }
    if (!clientId && hasLiveSession) {
      return {
        attached: session.clients.size > 0,
        pinned: session.isPinnedByAny(),
        unreadCount: 0,
      };
    }
    return {
      attached: false,
      pinned: false,
      unreadCount: activeBroker ? brokerDelta : 0,
    };
  }

  detachClientEverywhere(clientId, keepTargetKey = null, { keepPinned = false } = {}) {
    if (!clientId) return;
    const now = Date.now();
    for (const [key, session] of this.sessions.entries()) {
      if (keepTargetKey && key === keepTargetKey) continue;
      const entry = session.clients.get(clientId);
      if (!entry) continue;
      if (keepPinned && entry.pinned) {
        if (entry.activeView) {
          entry.activeView = false;
          entry.seenDeviceCount = session.deviceLineCount;
        }
        entry.lastSeenMs = now;
        continue;
      }
      const rem = session.removeClient(clientId);
      if (rem === 0) {
        session.destroy();
        this.sessions.delete(key);
      }
    }
  }

  async detachClient(targetKey, clientId) {
    const key = canonicalTargetKey(targetKey);
    const session = this.sessions.get(key);
    if (!session) {
      if (clientId) this.markClientSeen(clientId);
      return { detached: true };
    }
    if (clientId) {
      this.markClientSeen(clientId);
      const entry = session.clients.get(clientId);
      if (entry?.activeView) {
        const exactLines = await this._queryBrokerLinesLogged(session.brokerInfo);
        this._setReadCursor(clientId, key, {
          brokerPid: session.brokerInfo?.pid ?? null,
          seenLinesLogged: exactLines,
          seenSessionId: null,
          seenDeviceCount: null,
          seenSeq: null,
        });
      }
      const rem = session.removeClient(clientId);
      if (rem === 0) {
        session.destroy();
        this.sessions.delete(key);
      }
    } else {
      session.destroy();
      this.sessions.delete(key);
    }
    return { detached: true };
  }

  async snapshotActiveViewCursors(cid, exceptKey = null) {
    if (!cid) return;
    for (const [otherKey, otherSess] of this.sessions.entries()) {
      if (exceptKey && otherKey === exceptKey) continue;
      const otherEntry = otherSess.clients.get(cid);
      if (!otherEntry?.activeView) continue;
      const exactLines = await this._queryBrokerLinesLogged(otherSess.brokerInfo);
      if (otherEntry.pinned) {
        this._setReadCursor(cid, otherKey, {
          brokerPid: otherSess.brokerInfo?.pid ?? null,
          seenLinesLogged: exactLines,
          seenSessionId: otherSess.sessionId,
          seenDeviceCount: otherSess.deviceLineCount,
          seenSeq: otherSess.seq,
        });
      } else {
        this._setReadCursor(cid, otherKey, {
          brokerPid: otherSess.brokerInfo?.pid ?? null,
          seenLinesLogged: exactLines,
          seenSessionId: null,
          seenDeviceCount: null,
          seenSeq: null,
        });
      }
    }
  }

  async _snapshotActiveViewCursors(cid, exceptKey = null) {
    return this.snapshotActiveViewCursors(cid, exceptKey);
  }

  async _attachClientSession({ key, portUrl, baud, cid, pinned, activeView, spawnIfMissing }) {
    this.touchClientPresence(cid);

    let broker = await findActiveBroker(key);
    if (broker && (broker.unresponsive || broker.state === 'unresponsive')) {
      throw new Error(`Broker for '${key}' is unresponsive; click Stop to terminate and clean up`);
    }
    if (!broker && spawnIfMissing) {
      broker = await ensureBroker({ portUrl: portUrl || key, baud });
    }
    if (!broker) {
      throw new Error(`No active serial monitor broker for '${key}'`);
    }
    if (broker.unresponsive || broker.state === 'unresponsive') {
      throw new Error(`Broker for '${key}' is unresponsive; click Stop to terminate and clean up`);
    }

    if (activeView) {
      await this.snapshotActiveViewCursors(cid, key);
      this.detachClientEverywhere(cid, key, { keepPinned: true });
    }

    let session = this.sessions.get(key);
    if (session && (session._closed || session.state === 'stopped')) {
      session.destroy();
      this.sessions.delete(key);
      session = null;
    }

    const reusingLiveSession = Boolean(session);
    const prevCursor = this._getReadCursor(cid, key);
    const existingEntry = reusingLiveSession ? session.clients.get(cid) || null : null;
    const brokerLines = Number(broker.lines_logged ?? 0);
    const brkUnread =
      prevCursor && prevCursor.brokerPid === (broker.pid ?? null)
        ? Math.max(0, brokerLines - prevCursor.seenLinesLogged)
        : 0;

    let unreadCount = 0;
    if (activeView) {
      if (reusingLiveSession && existingEntry && !existingEntry.activeView) {
        unreadCount = Math.max(0, session.deviceLineCount - existingEntry.seenDeviceCount);
      } else if (!reusingLiveSession || !existingEntry) {
        unreadCount = brkUnread;
      }
    }
    const prevSeenSeq =
      reusingLiveSession && prevCursor?.seenSessionId === session.sessionId ? prevCursor.seenSeq : null;

    if (!session) {
      session = new StreamSession({
        targetKey: key,
        portUrl: broker.port_url || portUrl || key,
        baud: broker.baud || baud,
        ackTimeoutMs: this.ackTimeoutMs,
      });
      session.brokerInfo = broker;
      this.sessions.set(key, session);
      session.touchClient(cid, {
        ...(typeof pinned === 'boolean' ? { pinned } : {}),
        activeView: Boolean(activeView),
        markRead: Boolean(activeView),
      });
      await session.start({ spawnIfMissing: false });
    } else {
      session.brokerInfo = broker;
      const existingActive = Boolean(existingEntry?.activeView);
      session.touchClient(cid, {
        ...(typeof pinned === 'boolean' ? { pinned } : {}),
        activeView: Boolean(activeView) || existingActive,
        markRead: Boolean(activeView),
      });
      session.scheduleStatusRefresh(10);
    }

    await this._settleInitialTailReplay(session, !reusingLiveSession && brokerLines > 0);

    if (activeView) {
      const unreadStartSeq = this._findUnreadStartSeq(
        session.lines,
        unreadCount,
        reusingLiveSession ? prevSeenSeq : null
      );
      session.touchClient(cid, { activeView: true, markRead: true });
      this._setReadCursor(cid, key, {
        brokerPid: broker.pid ?? null,
        seenLinesLogged: brokerLines,
        seenSessionId: session.sessionId,
        seenDeviceCount: session.deviceLineCount,
        seenSeq: session.seq,
      });
      return {
        session,
        snapshot: {
          ...session.getSnapshot(0),
          unreadCount,
          unreadStartSeq,
        },
      };
    }

    if (!existingEntry) {
      const ent = session.clients.get(cid);
      if (ent) {
        ent.seenDeviceCount = Math.max(0, session.deviceLineCount - brkUnread);
      }
      const firstUnreadSeq =
        brkUnread > 0 ? this._findUnreadStartSeq(session.lines, brkUnread, null) : null;
      const preservedSeenSeq =
        brkUnread === 0 ? session.seq : firstUnreadSeq !== null ? firstUnreadSeq - 1 : session.seq;
      this._setReadCursor(cid, key, {
        brokerPid: broker.pid ?? null,
        seenLinesLogged: Math.max(0, brokerLines - brkUnread),
        seenSessionId: session.sessionId,
        seenDeviceCount: ent ? ent.seenDeviceCount : session.deviceLineCount,
        seenSeq: preservedSeenSeq,
      });
    }

    return { session, snapshot: null };
  }

  async connect({ portUrl, targetKey, baud = DEFAULT_BAUD, clientId, spawnIfMissing = true }) {
    const key = canonicalTargetKey(targetKey || portUrl);
    if (!key) throw new Error('Missing targetKey or portUrl');
    const cid = clientId || 'default';
    const { snapshot } = await this._attachClientSession({
      key,
      portUrl,
      baud,
      cid,
      pinned: undefined,
      activeView: true,
      spawnIfMissing,
    });
    return snapshot;
  }

  async setPin({ portUrl, targetKey, baud = DEFAULT_BAUD, clientId, pinned, activeView = false, spawnIfMissing = true }) {
    const key = canonicalTargetKey(targetKey || portUrl);
    if (!key) throw new Error('Missing targetKey or portUrl');
    const cid = clientId || 'default';

    if (!pinned) {
      this.touchClientPresence(cid);
      const session = this.sessions.get(key);
      if (!session || session._closed) {
        return { targetKey: key, pinned: false, attached: false, snapshot: null };
      }
      const entry = session.clients.get(cid);
      if (!entry) {
        return { targetKey: key, pinned: false, attached: false, snapshot: null };
      }
      entry.pinned = false;
      if (!entry.activeView) {
        const currentUnread = Math.max(0, session.deviceLineCount - entry.seenDeviceCount);
        const exactLines = await this._queryBrokerLinesLogged(session.brokerInfo);
        this._setReadCursor(cid, key, {
          brokerPid: session.brokerInfo?.pid ?? null,
          seenLinesLogged: Math.max(0, exactLines - currentUnread),
          seenSessionId: null,
          seenDeviceCount: null,
          seenSeq: null,
        });
        const rem = session.removeClient(cid);
        if (rem === 0) {
          session.destroy();
          this.sessions.delete(key);
        }
        return { targetKey: key, pinned: false, attached: false, snapshot: null };
      }
      return { targetKey: key, pinned: false, attached: true, snapshot: null };
    }

    const { snapshot } = await this._attachClientSession({
      key,
      portUrl,
      baud,
      cid,
      pinned: true,
      activeView: Boolean(activeView),
      spawnIfMissing,
    });

    return {
      targetKey: key,
      pinned: true,
      attached: true,
      snapshot,
    };
  }

  async poll({ targetKey, clientId, sinceSeq = 0, sinceStateSeq = 0, waitMs = 10_000 }) {
    const key = canonicalTargetKey(targetKey);
    const cid = clientId || 'default';
    this.touchClientPresence(cid);
    const session = this.sessions.get(key);
    if (!session || session._closed) {
      const liveBroker = await findActiveBroker(key);
      return {
        sessionId: null,
        targetKey: key,
        streamState: 'detached',
        stateSeq: 0,
        seq: 0,
        truncated: false,
        lastError: null,
        broker: serializeBrokerInfo(liveBroker),
        lines: [],
      };
    }

    session.touchClient(cid, { activeView: true, markRead: true });
    const parsedWait = Number(waitMs);
    return session.waitForUpdate({
      sinceSeq: Number(sinceSeq) || 0,
      sinceStateSeq: Number(sinceStateSeq) || 0,
      waitMs: Number.isFinite(parsedWait) ? parsedWait : 10_000,
    });
  }

  async executeAction(targetKey, action, params = {}) {
    const key = canonicalTargetKey(targetKey);
    const broker = await findActiveBroker(key);
    if (!broker) {
      if (action === 'stop') {
        const sess = this.sessions.get(key);
        if (sess) {
          sess.destroy();
          this.sessions.delete(key);
        }
        return { ok: true, state: 'stopped' };
      }
      throw new Error(`No active serial monitor broker running for ${key}`);
    }

    const ctrlHost = broker.ctrl_host;
    const ctrlPort = Number(broker.ctrl_port);
    const session = this.sessions.get(key);

    if (action === 'stop') {
      if (session) {
        session.markIntentionalStop();
      }
      let resp = null;
      const isUnresponsive = Boolean(broker.unresponsive || broker.state === 'unresponsive');
      if (!isUnresponsive) {
        try {
          resp = await sendCtrlRequest(ctrlHost, ctrlPort, { cmd: 'stop' }, 1500);
        } catch {
          resp = null;
        }
      }
      if (!resp?.ok) {
        const pythonExe = await discoverPythonExecutable();
        const { scriptPath } = resolveBrokerPaths();
        try {
          await new Promise((resolveStop, rejectStop) => {
            execFile(
              pythonExe,
              [scriptPath, 'stop', '--port', key],
              { windowsHide: true, timeout: 10_000, env: buildCliChildEnv() },
              (err, stdout, stderr) => {
                if (err) {
                  const detail = (stderr || stdout || err.message || '').toString().trim();
                  rejectStop(new Error(`Failed to stop unresponsive serial broker: ${detail}`));
                  return;
                }
                resolveStop();
              }
            );
          });
          resp = { ok: true, state: 'stopped', fallback: true };
        } catch (err) {
          const stillActive = await findActiveBroker(key);
          if (!stillActive) {
            resp = { ok: true, state: 'stopped', fallback: true };
          } else {
            throw err;
          }
        }
      }
      if (session) {
        session.destroy();
        this.sessions.delete(key);
      }
      return resp;
    }

    if (broker.unresponsive || broker.state === 'unresponsive') {
      throw new Error(`Broker for '${key}' is unresponsive; click Stop to terminate and clean up`);
    }

    const spec = ACTION_SPECS[action];
    if (!spec) {
      throw new Error(`Unsupported broker action '${action}'`);
    }

    const resp = await sendCtrlRequest(ctrlHost, ctrlPort, spec.buildPayload(params), spec.timeoutMs);
    if (!resp?.ok) {
      throw new Error(resp?.error || spec.defaultError);
    }
    session?.scheduleStatusRefresh(50);
    return resp;
  }

  closeAll() {
    clearInterval(this._sweepTimer);
    for (const session of this.sessions.values()) {
      session.destroy();
    }
    this.sessions.clear();
    this.knownClients.clear();
    this._baselinedClients.clear();
    this.clientReadState.clear();
    this.clientLastSeen.clear();
  }
}
