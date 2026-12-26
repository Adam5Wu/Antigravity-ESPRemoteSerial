/**
 * Serial target normalization, endpoint parsing, baud validation, and sort configuration.
 */

export const DEFAULT_BAUD = 74880;
export const DEFAULT_RFC2217_PORT = 3030;
export const DEFAULT_SORT_BY = 'endpoint';
export const DEFAULT_SORT_DIR = 'asc';

const VALID_SORT_BY = new Set(['endpoint', 'nickname']);
const VALID_SORT_DIR = new Set(['asc', 'desc']);

export class HttpError extends Error {
  constructor(status, message, code = 'INVALID_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function parseValidBaud(value, fallback = DEFAULT_BAUD) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  if (typeof value === 'boolean') {
    throw new HttpError(400, 'Baud rate must be an integer between 300 and 12,000,000');
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 300 || n > 12_000_000) {
    throw new HttpError(400, 'Baud rate must be an integer between 300 and 12,000,000');
  }
  return n;
}

export function parseValidTcpPort(value, fallback = DEFAULT_RFC2217_PORT) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return fallback;
    if (!/^\d+$/.test(trimmed)) {
      throw new HttpError(400, 'TCP port must be an integer between 1 and 65535');
    }
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new HttpError(400, 'TCP port must be an integer between 1 and 65535');
    }
    return n;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new HttpError(400, 'TCP port must be an integer between 1 and 65535');
    }
    return value;
  }
  throw new HttpError(400, 'TCP port must be an integer between 1 and 65535');
}

/**
 * Exact JavaScript equivalent of `canonical_target_key(port_spec)` in `serial_monitor.py`.
 */
export function canonicalTargetKey(portSpec) {
  const spec = String(portSpec || '').trim();
  const schemeIdx = spec.indexOf('://');
  if (schemeIdx !== -1) {
    const scheme = spec.slice(0, schemeIdx).toLowerCase();
    let rest = spec.slice(schemeIdx + 3);
    const qIdx = rest.indexOf('?');
    if (qIdx !== -1) rest = rest.slice(0, qIdx);
    const hIdx = rest.indexOf('#');
    if (hIdx !== -1) rest = rest.slice(0, hIdx);
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) {
      return `${scheme}://${rest.toLowerCase()}`;
    }
    const netloc = rest.slice(0, slashIdx).toLowerCase();
    const path = rest.slice(slashIdx);
    return `${scheme}://${netloc}${path}`;
  }
  return spec.toLowerCase();
}

export function ensureIgnSetControl(url) {
  const s = String(url || '').trim();
  if (/^rfc2217:\/\//i.test(s) && !s.includes('?')) {
    return `${s}?ign_set_control`;
  }
  return s;
}

/**
 * Extract human-friendly endpoint info from a `portUrl` or `targetKey`.
 */
export function describeEndpoint(portSpec) {
  const key = canonicalTargetKey(portSpec);
  const schemeIdx = key.indexOf('://');
  if (schemeIdx !== -1) {
    const scheme = key.slice(0, schemeIdx);
    const rest = key.slice(schemeIdx + 3);
    const slashIdx = rest.indexOf('/');
    const netloc = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    let host = netloc;
    let port = null;
    const colonIdx = netloc.lastIndexOf(':');
    if (colonIdx > 0 && !netloc.endsWith(']')) {
      host = netloc.slice(0, colonIdx);
      const rawPort = netloc.slice(colonIdx + 1);
      if (/^\d+$/.test(rawPort)) {
        const parsedPort = Number(rawPort);
        if (Number.isSafeInteger(parsedPort)) port = parsedPort;
      }
    }
    return {
      isRemote: true,
      scheme,
      host,
      port,
      displayEndpoint: netloc,
    };
  }
  const raw = String(portSpec || '').trim();
  const upperCom = /^com\d+$/i.test(raw) ? raw.toUpperCase() : raw || key;
  return {
    isRemote: false,
    scheme: 'serial',
    host: upperCom,
    port: null,
    displayEndpoint: upperCom,
  };
}

/**
 * Normalize user target inputs (`{ host, port, baud, portUrl, nickname }`) into a validated spec.
 */
export function normalizeTargetInput(input = {}) {
  const rawBaud = parseValidBaud(input.baud, DEFAULT_BAUD);

  const nickname = typeof input.nickname === 'string' ? input.nickname.trim().slice(0, 64) : '';
  let portUrl = typeof input.portUrl === 'string' ? input.portUrl.trim() : '';
  const hostInput = typeof input.host === 'string' ? input.host.trim() : '';

  if (!portUrl) {
    if (!hostInput) {
      throw new HttpError(400, 'Host/IP (or COM port) is required');
    }

    if (hostInput.includes('://')) {
      portUrl = hostInput;
    } else if (/^com\d+$/i.test(hostInput)) {
      portUrl = hostInput.toUpperCase();
    } else {
      let host = hostInput;
      let rawPort = input.port;
      let hasExplicitInlinePort = false;

      if (host.startsWith('[')) {
        const closeIdx = host.indexOf(']');
        if (closeIdx === -1) {
          throw new HttpError(400, `Invalid host '${host}'`);
        }
        if (closeIdx + 1 < host.length) {
          if (host[closeIdx + 1] !== ':') {
            throw new HttpError(400, `Invalid host '${host}'`);
          }
          hasExplicitInlinePort = true;
          rawPort = host.slice(closeIdx + 2);
          host = host.slice(0, closeIdx + 1);
        }
      } else {
        const colonIdx = host.lastIndexOf(':');
        if (colonIdx !== -1) {
          hasExplicitInlinePort = true;
          rawPort = host.slice(colonIdx + 1);
          host = host.slice(0, colonIdx);
        }
      }

      if (!host || /[\s/?#\\]/.test(host)) {
        throw new HttpError(400, `Invalid host '${host}'`);
      }

      if (hasExplicitInlinePort && String(rawPort ?? '').trim() === '') {
        throw new HttpError(400, 'TCP port must be an integer between 1 and 65535');
      }

      const portNum = parseValidTcpPort(rawPort, DEFAULT_RFC2217_PORT);
      portUrl = `rfc2217://${host}:${portNum}?ign_set_control`;
    }
  }

  portUrl = ensureIgnSetControl(portUrl);

  const targetKey = canonicalTargetKey(portUrl);
  if (!targetKey) {
    throw new HttpError(400, 'Invalid serial port target');
  }
  const endpoint = describeEndpoint(portUrl);
  if (endpoint.isRemote) {
    if (!endpoint.host || endpoint.port === null) {
      throw new HttpError(400, 'Remote RFC2217 target requires both host and TCP port (e.g. 192.168.1.50:3030)');
    }
    parseValidTcpPort(endpoint.port);
  }

  return {
    targetKey,
    portUrl,
    baud: rawBaud,
    nickname,
    ...endpoint,
  };
}

export function normalizeSortConfig(input = {}, { strict = false, fallback = null } = {}) {
  const fbBy = VALID_SORT_BY.has(fallback?.sortBy) ? fallback.sortBy : DEFAULT_SORT_BY;
  const fbDir = VALID_SORT_DIR.has(fallback?.sortDir) ? fallback.sortDir : DEFAULT_SORT_DIR;

  let sortBy = fbBy;
  if (input?.sortBy !== undefined) {
    const rawBy = typeof input.sortBy === 'string' ? input.sortBy.trim().toLowerCase() : '';
    if (VALID_SORT_BY.has(rawBy)) {
      sortBy = rawBy;
    } else if (strict) {
      throw new HttpError(400, "Invalid sortBy; expected 'endpoint' or 'nickname'");
    }
  }

  let sortDir = fbDir;
  if (input?.sortDir !== undefined) {
    const rawDir = typeof input.sortDir === 'string' ? input.sortDir.trim().toLowerCase() : '';
    if (VALID_SORT_DIR.has(rawDir)) {
      sortDir = rawDir;
    } else if (strict) {
      throw new HttpError(400, "Invalid sortDir; expected 'asc' or 'desc'");
    }
  }

  return { sortBy, sortDir };
}
