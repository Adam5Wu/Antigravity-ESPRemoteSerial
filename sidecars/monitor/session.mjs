/**
 * Live `subscribe` stream session to a single `serial_monitor.py` broker,
 * log-line parsing, v2.0.0 out-of-band structured frame handling, and camelCase serialization.
 */

import net from 'node:net';
import { ensureBroker, findActiveBroker } from './brokerIpc.mjs';
import { DEFAULT_BAUD } from './targets.mjs';

const MAX_BUFFER_LINES = 5000;
const INITIAL_TAIL_LINES = 400;
export const CLIENT_LEASE_TTL_MS = 15_000;
export const DEFAULT_ACK_TIMEOUT_MS = 5_000;

export const BROKER_STOP_SENTINEL = '=== [BROKER_STOPPED] ===';
export const BROKER_REPLAY_END_SENTINEL = '=== [BROKER_REPLAY_END] ===';
export const BROKER_STATE_PREFIX = '=== [BROKER_STATE] ';

const LINE_TS_RE = /^\[(\d{4}-\d{2}-\d{2}\s+(\d{2}:\d{2}:\d{2}\.\d{3}))\]\s?(.*)$/;
const META_RE = /^===\s*\[MONITOR\]\s*(.*?)\s*===$/;
const MARK_RE = /^===\s*\[MARK\]\s*(.*?)\s*===$/;

export function parseBrokerLogLine(rawLine, seq) {
  const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const match = LINE_TS_RE.exec(clean);
  if (!match) {
    return { seq, fullTs: '', ts: '', kind: 'device', text: clean };
  }
  const [, fullTs, shortTs, body] = match;
  const metaMatch = META_RE.exec(body);
  if (metaMatch) {
    return { seq, fullTs, ts: shortTs, kind: 'meta', text: metaMatch[1] };
  }
  const markMatch = MARK_RE.exec(body);
  if (markMatch) {
    return { seq, fullTs, ts: shortTs, kind: 'mark', text: markMatch[1] };
  }
  return { seq, fullTs, ts: shortTs, kind: 'device', text: body };
}

function formatNowShortTs() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
}

export function serializeBrokerInfo(broker) {
  if (!broker) return null;
  return {
    pid: broker.pid,
    state: broker.state || 'unknown',
    unresponsive: Boolean(broker.unresponsive || broker.state === 'unresponsive'),
    baud: broker.baud,
    watcherCount: Number(broker.watcher_count ?? 0),
    watchers: Array.isArray(broker.watchers) ? broker.watchers : [],
    leaseHolder: broker.lease_holder || null,
    linesLogged: Number(broker.lines_logged ?? 0),
    bytesRx: Number(broker.bytes_rx ?? 0),
    idleSecondsRemaining:
      typeof broker.idle_seconds_remaining === 'number' ? broker.idle_seconds_remaining : null,
    startedAt: broker.started_at || null,
    logFile: broker.log_file || null,
    logStorage: broker.log_storage || null,
  };
}

let nextSessionCounter = 1;

export class StreamSession {
  constructor({ targetKey, portUrl, baud, ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS }) {
    this.sessionId = `s${Date.now().toString(36)}_${nextSessionCounter++}`;
    this.targetKey = targetKey;
    this.portUrl = portUrl || targetKey;
    this.baud = baud || DEFAULT_BAUD;
    this.ackTimeoutMs = Number.isFinite(Number(ackTimeoutMs)) ? Number(ackTimeoutMs) : DEFAULT_ACK_TIMEOUT_MS;

    this.state = 'connecting'; // connecting | attached | reconnecting | stopped | detached
    this.lastError = null;
    this.brokerInfo = null;

    this.seq = 0;
    this.stateSeq = 1;
    this.deviceLineCount = 0;
    this.lines = []; // { seq, fullTs, ts, kind, text }

    this.clients = new Map(); // clientId -> { lastSeenMs, pinned, activeView, seenDeviceCount }
    this.waiters = new Set(); // () => void

    this._socket = null;
    this._closed = false;
    this._intentionalStop = false;
    this._firstAttach = true;
    this._inReplay = false;
    this._reconnectTimer = null;
    this._ackTimer = null;
    this._statusRefreshTimer = null;
    this._refreshInFlight = false;
    this._refreshPending = false;
  }

  touchClient(clientId, opts = {}) {
    if (!clientId) return null;
    const now = Date.now();
    let entry = this.clients.get(clientId);
    if (!entry) {
      entry = {
        lastSeenMs: now,
        pinned: false,
        activeView: false,
        seenDeviceCount: this.deviceLineCount,
      };
      this.clients.set(clientId, entry);
    }
    entry.lastSeenMs = now;
    if (typeof opts.pinned === 'boolean') {
      entry.pinned = opts.pinned;
    }
    if (typeof opts.activeView === 'boolean') {
      entry.activeView = opts.activeView;
    }
    if (entry.activeView || opts.markRead) {
      entry.seenDeviceCount = this.deviceLineCount;
    }
    return entry;
  }

  refreshClientTimestamp(clientId, nowMs = Date.now()) {
    if (!clientId) return;
    const entry = this.clients.get(clientId);
    if (entry) {
      entry.lastSeenMs = nowMs;
    }
  }

  getClientMeta(clientId) {
    if (!clientId) return null;
    const entry = this.clients.get(clientId);
    if (!entry) return null;
    return {
      attached: true,
      pinned: Boolean(entry.pinned),
      activeView: Boolean(entry.activeView),
      unreadCount: entry.activeView ? 0 : Math.max(0, this.deviceLineCount - entry.seenDeviceCount),
    };
  }

  isPinnedByAny() {
    for (const entry of this.clients.values()) {
      if (entry.pinned) return true;
    }
    return false;
  }

  removeClient(clientId) {
    this.clients.delete(clientId);
    return this.clients.size;
  }

  pruneExpiredClients(nowMs = Date.now(), leaseTtlMs = CLIENT_LEASE_TTL_MS) {
    for (const [cid, entry] of this.clients.entries()) {
      if (nowMs - entry.lastSeenMs > leaseTtlMs) {
        this.clients.delete(cid);
      }
    }
    return this.clients.size;
  }

  markIntentionalStop() {
    this._intentionalStop = true;
  }

  _bumpState() {
    this.stateSeq++;
    this._notifyWaiters();
  }

  _pushLine(entry) {
    this.lines.push(entry);
    if (this.lines.length > MAX_BUFFER_LINES) {
      this.lines.splice(0, this.lines.length - MAX_BUFFER_LINES);
    }
    if (entry.kind === 'device') {
      this.deviceLineCount++;
      for (const client of this.clients.values()) {
        if (client.activeView) {
          client.seenDeviceCount = this.deviceLineCount;
        }
      }
    }
    this._notifyWaiters();
  }

  _pushSystemNotice(text) {
    const seq = ++this.seq;
    this._pushLine({
      seq,
      fullTs: '',
      ts: formatNowShortTs(),
      kind: 'meta',
      text,
    });
  }

  _notifyWaiters() {
    if (this.waiters.size === 0) return;
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const wake of pending) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
  }

  applyBrokerInfo(latest) {
    if (!latest || this._closed) return;
    const prev = this.brokerInfo;
    const prevLeasePid = prev?.lease_holder?.pid ?? null;
    const nextLeasePid = latest?.lease_holder?.pid ?? null;
    const stateChanged =
      !prev ||
      prev.pid !== latest.pid ||
      prev.state !== latest.state ||
      prev.baud !== latest.baud ||
      prev.watcher_count !== latest.watcher_count ||
      prev.log_storage !== latest.log_storage ||
      prev.log_file !== latest.log_file ||
      prevLeasePid !== nextLeasePid;

    this.brokerInfo = latest;
    this.portUrl = latest.port_url || this.portUrl;
    this.baud = latest.baud || this.baud;
    if (stateChanged) {
      this._bumpState();
    }
  }

  scheduleStatusRefresh(delayMs = 40) {
    if (this._closed) return;
    if (this._refreshInFlight) {
      this._refreshPending = true;
      return;
    }
    if (this._statusRefreshTimer) return;

    this._statusRefreshTimer = setTimeout(async () => {
      this._statusRefreshTimer = null;
      if (this._closed) return;
      this._refreshInFlight = true;
      let nextDelay = null;
      try {
        const latest = await findActiveBroker(this.targetKey);
        if (latest) {
          this.applyBrokerInfo(latest);
          if (latest.state === 'starting' || latest.state === 'resuming') {
            nextDelay = 250;
          }
        }
      } catch {
        // ignore transient ping failure
      } finally {
        this._refreshInFlight = false;
        if (!this._closed) {
          if (this._refreshPending) {
            this._refreshPending = false;
            this.scheduleStatusRefresh(35);
          } else if (nextDelay !== null) {
            this.scheduleStatusRefresh(nextDelay);
          }
        }
      }
    }, delayMs);
  }

  async start({ spawnIfMissing = false } = {}) {
    if (this._closed) return;
    this._connectLoop(spawnIfMissing);
  }

  async _connectLoop(spawnIfMissing) {
    if (this._closed) return;

    let broker =
      this._firstAttach && this.brokerInfo?.ctrl_host && this.brokerInfo?.ctrl_port
        ? this.brokerInfo
        : await findActiveBroker(this.targetKey);
    if (!broker && spawnIfMissing && !this._intentionalStop) {
      try {
        broker = await ensureBroker({ portUrl: this.portUrl, baud: this.baud });
      } catch (err) {
        this.state = 'reconnecting';
        this.lastError = err.message;
        this._bumpState();
        this._scheduleReconnect(1200, true);
        return;
      }
    }

    if (!broker) {
      this.state = 'stopped';
      this.brokerInfo = null;
      this._bumpState();
      return;
    }

    if (broker.unresponsive || broker.state === 'unresponsive') {
      this.brokerInfo = broker;
      this.portUrl = broker.port_url || this.portUrl;
      this.baud = broker.baud || this.baud;
      this.state = 'stopped';
      this.lastError = `Broker for '${this.targetKey}' is unresponsive; click Stop to terminate and clean up`;
      this._bumpState();
      return;
    }

    this.brokerInfo = broker;
    this.portUrl = broker.port_url || this.portUrl;
    this.baud = broker.baud || this.baud;

    const tailLines = this._firstAttach ? INITIAL_TAIL_LINES : 0;
    this._inReplay = true;
    const sock = net.createConnection({
      host: broker.ctrl_host,
      port: Number(broker.ctrl_port),
    });
    this._socket = sock;
    sock.setKeepAlive(true, 15_000);

    let gotAck = false;
    let buf = '';
    let stoppedSentinelSeen = false;

    const clearAckTimer = () => {
      if (this._ackTimer) {
        clearTimeout(this._ackTimer);
        this._ackTimer = null;
      }
    };
    clearAckTimer();
    if (this.ackTimeoutMs > 0) {
      this._ackTimer = setTimeout(() => {
        this._ackTimer = null;
        if (!gotAck && !this._closed && this._socket === sock) {
          this.lastError = `Timed out waiting for broker subscribe ack after ${this.ackTimeoutMs}ms`;
          sock.destroy();
        }
      }, this.ackTimeoutMs);
      this._ackTimer.unref?.();
    }

    sock.on('connect', () => {
      if (this._closed) {
        sock.destroy();
        return;
      }
      const req = {
        cmd: 'subscribe',
        tail_lines: tailLines,
        client_pid: process.pid,
        label: 'serial-ui',
        structured_events: true,
      };
      sock.write(`${JSON.stringify(req)}\n`, 'utf-8');
    });

    sock.on('data', (chunk) => {
      if (this._closed) return;
      buf += chunk.toString('utf-8');
      let nlIdx;
      while ((nlIdx = buf.indexOf('\n')) !== -1) {
        const rawLine = buf.slice(0, nlIdx);
        buf = buf.slice(nlIdx + 1);

        if (!gotAck) {
          gotAck = true;
          clearAckTimer();
          try {
            const ack = JSON.parse(rawLine.trim());
            if (!ack?.ok) {
              this.lastError = ack?.error || 'Broker rejected subscription';
              this.state = 'stopped';
              this._bumpState();
              sock.destroy();
              return;
            }
            this._firstAttach = false;
            this.state = 'attached';
            this.lastError = null;
            if (this.brokerInfo) {
              this.brokerInfo = {
                ...this.brokerInfo,
                ...(ack.state ? { state: ack.state } : {}),
                ...(ack.log_file ? { log_file: ack.log_file } : {}),
                ...(ack.log_storage ? { log_storage: ack.log_storage } : {}),
                ...('lease_holder' in ack ? { lease_holder: ack.lease_holder } : {}),
              };
            }
            this.scheduleStatusRefresh(20);
            this._bumpState();
          } catch (err) {
            this.lastError = `Malformed subscribe ack: ${err.message}`;
            sock.destroy();
            return;
          }
          continue;
        }

        const trimmedLine = rawLine.trim();
        if (trimmedLine === BROKER_STOP_SENTINEL) {
          stoppedSentinelSeen = true;
          this._intentionalStop = true;
          this.state = 'stopped';
          this.brokerInfo = null;
          this._pushSystemNotice('Broker stopped');
          this._bumpState();
          sock.destroy();
          return;
        }

        if (trimmedLine === BROKER_REPLAY_END_SENTINEL) {
          this._inReplay = false;
          this._notifyWaiters();
          continue;
        }

        if (trimmedLine.startsWith(BROKER_STATE_PREFIX) && trimmedLine.endsWith(' ===')) {
          const jsonStr = trimmedLine.slice(BROKER_STATE_PREFIX.length, -4);
          try {
            const patch = JSON.parse(jsonStr);
            if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
              const base = this.brokerInfo ? { ...this.brokerInfo } : {};
              if ('state' in patch) base.state = patch.state;
              if ('log_storage' in patch) base.log_storage = patch.log_storage;
              if ('log_file' in patch) base.log_file = patch.log_file;
              if ('lease_holder' in patch) base.lease_holder = patch.lease_holder;
              this.brokerInfo = base;
              this._bumpState();
            }
          } catch {
            // Ignore malformed structured state frame
          }
          continue;
        }

        const entry = parseBrokerLogLine(rawLine, ++this.seq);
        this._pushLine(entry);
        if (entry.kind === 'meta' || (entry.kind === 'device' && this._refreshPending)) {
          this.scheduleStatusRefresh(25);
        }
      }
    });

    sock.on('error', (err) => {
      if (this._closed || stoppedSentinelSeen || this._intentionalStop) return;
      this.lastError = err.message;
    });

    sock.on('close', () => {
      clearAckTimer();
      if (this._socket === sock) {
        this._socket = null;
      }
      if (this._closed) return;

      if (stoppedSentinelSeen || this._intentionalStop) {
        this.state = 'stopped';
        this.brokerInfo = null;
        this._bumpState();
        return;
      }

      if (this.clients.size === 0) {
        this.destroy();
        return;
      }

      this.state = 'reconnecting';
      this._bumpState();
      this._scheduleReconnect(600, true);
    });
  }

  _scheduleReconnect(delayMs, spawnIfMissing) {
    if (this._closed || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._closed && this.clients.size > 0 && !this._intentionalStop) {
        this._connectLoop(spawnIfMissing);
      }
    }, delayMs);
  }

  getSnapshot(sinceSeq = 0) {
    let slice = [];
    let truncated = false;

    if (this.lines.length > 0) {
      const oldestSeq = this.lines[0].seq;
      if (sinceSeq > 0 && sinceSeq < oldestSeq - 1) {
        truncated = true;
      }
      if (sinceSeq <= 0) {
        slice = this.lines.slice();
      } else {
        let idx = this.lines.length;
        while (idx > 0 && this.lines[idx - 1].seq > sinceSeq) {
          idx--;
        }
        slice = this.lines.slice(idx);
      }
    }

    return {
      sessionId: this.sessionId,
      targetKey: this.targetKey,
      portUrl: this.portUrl,
      baud: this.baud,
      streamState: this.state,
      stateSeq: this.stateSeq,
      seq: this.seq,
      truncated,
      lastError: this.lastError,
      broker: serializeBrokerInfo(this.brokerInfo),
      lines: slice,
    };
  }

  waitForUpdate({ sinceSeq = 0, sinceStateSeq = 0, waitMs = 10_000 } = {}) {
    if (
      this._closed ||
      this.seq > sinceSeq ||
      (sinceStateSeq > 0 && this.stateSeq !== sinceStateSeq) ||
      this.state === 'stopped'
    ) {
      return Promise.resolve(this.getSnapshot(sinceSeq));
    }

    const parsedWait = Number(waitMs);
    const clampedWait = Math.max(0, Math.min(Number.isFinite(parsedWait) ? parsedWait : 10_000, 15_000));
    if (clampedWait === 0) {
      return Promise.resolve(this.getSnapshot(sinceSeq));
    }

    return new Promise((resolve) => {
      let timer = null;
      const wake = () => {
        if (timer) clearTimeout(timer);
        this.waiters.delete(wake);
        resolve(this.getSnapshot(sinceSeq));
      };
      this.waiters.add(wake);
      timer = setTimeout(wake, clampedWait);
    });
  }

  destroy() {
    if (this._closed) return;
    this._closed = true;
    this.state = 'detached';
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._ackTimer) {
      clearTimeout(this._ackTimer);
      this._ackTimer = null;
    }
    if (this._statusRefreshTimer) {
      clearTimeout(this._statusRefreshTimer);
      this._statusRefreshTimer = null;
    }
    if (this._socket) {
      try {
        this._socket.destroy();
      } catch {
        // ignore
      }
      this._socket = null;
    }
    this.clients.clear();
    this._notifyWaiters();
  }
}
