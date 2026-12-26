/**
 * Client-side target sorting (IPv4 numeric octets -> hostnames -> local COM ports; natural nickname collation).
 */

export const SORT_LABELS = { endpoint: 'IP / Host', nickname: 'Nickname' };

const NATURAL_COLLATOR =
  typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
    ? new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    : { compare: (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }) };

export function normalizeSortBy(val) {
  const s = String(val || '').trim().toLowerCase();
  return s === 'nickname' ? 'nickname' : 'endpoint';
}

export function normalizeSortDir(val) {
  const s = String(val || '').trim().toLowerCase();
  return s === 'desc' ? 'desc' : 'asc';
}

export function parseIpv4SortableInt(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host || '').trim());
  if (!m) return null;
  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  const o3 = Number(m[3]);
  const o4 = Number(m[4]);
  if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) return null;
  return (((o1 << 24) >>> 0) + (o2 << 16) + (o3 << 8) + o4) >>> 0;
}

export function getEndpointSortParts(item) {
  const host = String(item?.host || item?.displayEndpoint || '').trim();
  const ip = parseIpv4SortableInt(host);
  let group = 1;
  if (ip !== null) group = 0;
  else if (item?.isRemote === false) group = 2;
  const port = typeof item?.port === 'number' && Number.isFinite(item.port) ? item.port : -1;
  return { host, ip, group, port, targetKey: String(item?.targetKey || '') };
}

export function compareEndpoints(a, b) {
  const pa = getEndpointSortParts(a);
  const pb = getEndpointSortParts(b);
  if (pa.group !== pb.group) return pa.group - pb.group;
  if (pa.group === 0) {
    if (pa.ip !== pb.ip) return pa.ip - pb.ip;
  } else {
    const hostCmp = NATURAL_COLLATOR.compare(pa.host, pb.host);
    if (hostCmp !== 0) return hostCmp;
  }
  if (pa.port !== pb.port) return pa.port - pb.port;
  return NATURAL_COLLATOR.compare(pa.targetKey, pb.targetKey);
}

export function sortTargetsList(list, sortBy, sortDir) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const by = normalizeSortBy(sortBy);
  const sign = normalizeSortDir(sortDir) === 'desc' ? -1 : 1;
  return [...list].sort((a, b) => {
    if (by === 'nickname') {
      const nickA = String(a?.nickname || '').trim();
      const nickB = String(b?.nickname || '').trim();
      if (nickA && nickB) {
        const nickCmp = NATURAL_COLLATOR.compare(nickA, nickB) * sign;
        if (nickCmp !== 0) return nickCmp;
      } else if (nickA !== nickB) {
        return nickA ? -1 : 1;
      }
      return compareEndpoints(a, b);
    }
    const epCmp = compareEndpoints(a, b) * sign;
    if (epCmp !== 0) return epCmp;
    return NATURAL_COLLATOR.compare(String(a?.targetKey || ''), String(b?.targetKey || ''));
  });
}
