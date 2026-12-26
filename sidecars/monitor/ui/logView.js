/**
 * Terminal log viewport: ANSI/ESP-IDF parsing, highlight/filter matching, unread divider, and rAF batching.
 */

export const MAX_CLIENT_LINES = 5000;

const ANSI_TOKEN_RE = new RegExp('\\x1b\\[([0-9;]*)m|\\x1b\\[[0-9;?]*[A-Za-z]', 'g');

const SGR_FG_CLASSES = {
  30: 'fg-gray',
  90: 'fg-gray',
  31: 'fg-red',
  91: 'fg-red',
  32: 'fg-green',
  92: 'fg-green',
  33: 'fg-yellow',
  93: 'fg-yellow',
  34: 'fg-blue',
  94: 'fg-blue',
  35: 'fg-magenta',
  95: 'fg-magenta',
  36: 'fg-cyan',
  96: 'fg-cyan',
};

export function stripAnsi(str) {
  return String(str || '').replace(ANSI_TOKEN_RE, '');
}

export function detectHeuristicClass(plain) {
  if (/^\s*E\s*\(\d+\)/.test(plain) || /\b(Guru Meditation Error|Backtrace:|PANIC|FATAL)\b/i.test(plain)) {
    return 'lvl-err';
  }
  if (/^\s*W\s*\(\d+\)/.test(plain) || /^\s*\[?WARN(ING)?\]?[:\s]/i.test(plain)) {
    return 'lvl-warn';
  }
  if (/^\s*I\s*\(\d+\)/.test(plain)) {
    return 'lvl-info';
  }
  return '';
}

export function parseAnsiSegments(rawText) {
  const text = String(rawText || '');
  if (!text.includes('\x1b[')) {
    return [
      {
        text,
        fgClass: detectHeuristicClass(text),
        bold: false,
        dim: false,
      },
    ];
  }

  const segments = [];
  let fgClass = '';
  let bold = false;
  let dim = false;
  let lastIdx = 0;
  ANSI_TOKEN_RE.lastIndex = 0;

  const pushSeg = (segText) => {
    if (!segText) return;
    segments.push({ text: segText, fgClass, bold, dim });
  };

  let match;
  while ((match = ANSI_TOKEN_RE.exec(text)) !== null) {
    pushSeg(text.slice(lastIdx, match.index));
    lastIdx = ANSI_TOKEN_RE.lastIndex;

    if (match[1] !== undefined) {
      const codes = match[1] === '' ? [0] : match[1].split(';').map((c) => Number.parseInt(c || '0', 10));
      for (const code of codes) {
        if (code === 0) {
          fgClass = '';
          bold = false;
          dim = false;
        } else if (code === 1) {
          bold = true;
        } else if (code === 2) {
          dim = true;
        } else if (code === 22) {
          bold = false;
          dim = false;
        } else if (code === 39) {
          fgClass = '';
        } else if (SGR_FG_CLASSES[code]) {
          fgClass = SGR_FG_CLASSES[code];
        }
      }
    }
  }
  pushSeg(text.slice(lastIdx));
  return segments;
}

export function compileQuery(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    const lastSlash = trimmed.lastIndexOf('/');
    const pattern = trimmed.slice(1, lastSlash);
    const rawFlags = trimmed.slice(lastSlash + 1);
    if (pattern && /^[gimsuy]*$/.test(rawFlags)) {
      try {
        const flags = rawFlags.includes('g') ? rawFlags : `${rawFlags}g`;
        const re = new RegExp(pattern, flags);
        return {
          findRanges(str) {
            if (!str) return { matched: false, ranges: [] };
            re.lastIndex = 0;
            const ranges = [];
            let matched = false;
            let m;
            let guard = 0;
            while ((m = re.exec(str)) !== null && guard++ < 256) {
              matched = true;
              if (m[0].length === 0) {
                re.lastIndex = m.index + 1;
                if (re.lastIndex > str.length) break;
                continue;
              }
              ranges.push([m.index, m.index + m[0].length]);
            }
            return { matched, ranges };
          },
        };
      } catch {
        // Fall through to case-insensitive substring while regex is incomplete
      }
    }
  }

  const needle = trimmed.toLowerCase();
  const nLen = needle.length;
  return {
    findRanges(str) {
      if (!str) return { matched: false, ranges: [] };
      const lower = str.toLowerCase();
      const ranges = [];
      let pos = 0;
      let guard = 0;
      while (pos <= lower.length - nLen && guard++ < 256) {
        const idx = lower.indexOf(needle, pos);
        if (idx === -1) break;
        ranges.push([idx, idx + nLen]);
        pos = idx + nLen;
      }
      return { matched: ranges.length > 0, ranges };
    },
  };
}

export function computeUnreadDividerSeq(lines, unreadCount) {
  if (!Array.isArray(lines) || lines.length === 0 || unreadCount <= 0) return null;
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

export function createLogViewport({
  $,
  h,
  state,
  getSelectedTarget,
  env = globalThis,
}) {
  const doc = env.document;
  const raf = env.requestAnimationFrame;

  function createStyledRunNode(sliceText, seg, isHighlighted) {
    if (isHighlighted) {
      const mark = doc.createElement('mark');
      mark.className = 'match-hl';
      if (seg.bold) mark.classList.add('ansi-bold');
      mark.textContent = sliceText;
      return mark;
    }
    if (!seg.fgClass && !seg.bold && !seg.dim) {
      return doc.createTextNode(sliceText);
    }
    const span = doc.createElement('span');
    if (seg.fgClass) span.classList.add(seg.fgClass);
    if (seg.bold) span.classList.add('ansi-bold');
    if (seg.dim) span.classList.add('ansi-dim');
    span.textContent = sliceText;
    return span;
  }

  function appendSegmentsWithHighlights(container, segments, ranges) {
    if (!ranges || ranges.length === 0) {
      if (segments.length === 1 && !segments[0].bold && !segments[0].dim) {
        container.textContent = segments[0].text;
        if (segments[0].fgClass) container.classList.add(segments[0].fgClass);
        return;
      }
      for (const seg of segments) {
        if (!seg.text) continue;
        container.appendChild(createStyledRunNode(seg.text, seg, false));
      }
      return;
    }

    let charOffset = 0;
    let rIdx = 0;
    for (const seg of segments) {
      const len = seg.text.length;
      if (len === 0) continue;
      const segStart = charOffset;
      const segEnd = segStart + len;
      charOffset = segEnd;

      while (rIdx < ranges.length && ranges[rIdx][1] <= segStart) {
        rIdx++;
      }

      let cursor = segStart;
      while (cursor < segEnd) {
        if (rIdx >= ranges.length || ranges[rIdx][0] >= segEnd) {
          container.appendChild(createStyledRunNode(seg.text.slice(cursor - segStart, segEnd - segStart), seg, false));
          cursor = segEnd;
        } else if (cursor < ranges[rIdx][0]) {
          const plainEnd = Math.min(segEnd, ranges[rIdx][0]);
          container.appendChild(createStyledRunNode(seg.text.slice(cursor - segStart, plainEnd - segStart), seg, false));
          cursor = plainEnd;
        } else {
          const hlEnd = Math.min(segEnd, ranges[rIdx][1]);
          container.appendChild(createStyledRunNode(seg.text.slice(cursor - segStart, hlEnd - segStart), seg, true));
          cursor = hlEnd;
          if (cursor >= ranges[rIdx][1]) {
            rIdx++;
          }
        }
      }
    }
  }

  function getEntryDisplayBody(entry) {
    if (entry.kind === 'mark') return `MARK · ${entry.text}`;
    if (entry.kind === 'meta') return entry.text;
    return entry.plainText;
  }

  function evaluateEntryMatch(entry) {
    if (!state.querySpec) {
      return { matched: false, bodyRanges: null, tsRanges: null };
    }
    const bodyRes = state.querySpec.findRanges(getEntryDisplayBody(entry));
    const tsRes =
      state.showTs && entry.ts ? state.querySpec.findRanges(entry.ts) : { matched: false, ranges: [] };
    return {
      matched: bodyRes.matched || tsRes.matched,
      bodyRanges: bodyRes.ranges,
      tsRanges: tsRes.ranges,
    };
  }

  function buildUnreadDividerElement(count) {
    const row = h(
      'div',
      'unread-divider',
      null,
      h('span', 'unread-divider-line'),
      h('span', 'unread-divider-label', `${count} new message${count === 1 ? '' : 's'}`),
      h('span', 'unread-divider-line')
    );
    row.setAttribute('role', 'separator');
    return row;
  }

  function buildLineElement(entry, evalRes) {
    const row = h('div', `log-line kind-${entry.kind}`);
    row.dataset.seq = String(entry.seq);

    if (evalRes?.matched) {
      row.dataset.matched = '1';
      if (!state.filterOnly) {
        row.classList.add('line-matched');
      }
    }

    if (entry.kind === 'meta') {
      if (/\b(Paused|Reconnect|dropped|disconnected|Stopping|stopped|failed over|unavailable)\b/i.test(entry.plainText)) {
        row.classList.add('meta-warn');
      } else if (/\b(Connected|Reconnected|Resuming|started)\b/i.test(entry.plainText)) {
        row.classList.add('meta-ok');
      }
    }

    if (entry.ts) {
      const tsEl = h('span', 'log-ts');
      appendSegmentsWithHighlights(
        tsEl,
        [{ text: entry.ts, fgClass: '', bold: false, dim: false }],
        evalRes?.tsRanges
      );
      if (entry.fullTs) tsEl.title = entry.fullTs;
      row.appendChild(tsEl);
    }

    const txtEl = h('span', 'log-text');
    if (entry.kind === 'mark') {
      appendSegmentsWithHighlights(
        txtEl,
        [{ text: `MARK · ${entry.text}`, fgClass: '', bold: false, dim: false }],
        evalRes?.bodyRanges
      );
    } else if (entry.kind === 'meta') {
      appendSegmentsWithHighlights(
        txtEl,
        [{ text: entry.text, fgClass: '', bold: false, dim: false }],
        evalRes?.bodyRanges
      );
    } else {
      appendSegmentsWithHighlights(txtEl, parseAnsiSegments(entry.text), evalRes?.bodyRanges);
    }
    row.appendChild(txtEl);
    return row;
  }

  function renderFilterCounter() {
    const countEl = $('filter-count');
    const clearBtn = $('filter-clear');
    const hasQuery = Boolean(state.querySpec);
    clearBtn.classList.toggle('hidden', !state.filterRaw.length);
    if (!hasQuery) {
      countEl.classList.add('hidden');
      return;
    }
    countEl.textContent = `${state.filterMatchCount}/${state.filterTotalPool}`;
    countEl.classList.remove('hidden');
  }

  function updateFollowPill() {
    const pill = $('follow-pill');
    if (state.following) {
      pill.classList.add('hidden');
      state.scrolledUnreadCount = 0;
    } else {
      pill.textContent =
        state.scrolledUnreadCount > 0 ? `↓ Follow (${state.scrolledUnreadCount} new)` : '↓ Jump to bottom';
      pill.classList.remove('hidden');
    }
  }

  function scrollToBottom() {
    const vp = $('log-viewport');
    vp.scrollTop = vp.scrollHeight;
    state.following = true;
    state.scrolledUnreadCount = 0;
    updateFollowPill();
  }

  function appendMatchedEntry(frag, entry, evalRes) {
    if (state.filterOnly && state.querySpec && !evalRes.matched) return false;
    const divSeq = state.unreadDivider?.seq;
    const divCount = state.unreadDivider?.count || 0;
    if (!state.unreadDividerRendered && divCount > 0 && divSeq !== null && entry.seq >= divSeq) {
      frag.appendChild(buildUnreadDividerElement(divCount));
      state.unreadDividerRendered = true;
    }
    frag.appendChild(buildLineElement(entry, evalRes));
    return true;
  }

  function renderFullViewport() {
    state.pendingRenderQueue = [];
    state.unreadDividerRendered = false;
    state.filterMatchCount = 0;
    state.filterTotalPool = 0;
    const vp = $('log-viewport');
    vp.textContent = '';

    const frag = doc.createDocumentFragment();
    let count = 0;
    for (const entry of state.lines) {
      if (entry.seq <= state.clearedUpToSeq) continue;
      const evalRes = evaluateEntryMatch(entry);
      entry._matched = Boolean(evalRes.matched);
      state.filterTotalPool++;
      if (entry._matched) {
        state.filterMatchCount++;
      }
      if (appendMatchedEntry(frag, entry, evalRes)) {
        count++;
      }
    }

    if (count === 0) {
      let emptyText;
      if (state.filterOnly && state.querySpec) {
        emptyText = 'No lines match the current filter.';
      } else if (state.connecting) {
        emptyText = 'Connecting to serial broker…';
      } else if (state.attached) {
        emptyText = 'Attached — waiting for UART output…';
      } else {
        const tgt = getSelectedTarget();
        emptyText = tgt?.active
          ? 'Broker is running in background. Click Attach to stream live output.'
          : 'Broker is idle. Click Start to connect to this board.';
      }
      frag.appendChild(h('div', 'log-empty-hint', emptyText));
    }

    vp.appendChild(frag);
    renderFilterCounter();
    if (state.following) {
      scrollToBottom();
    } else {
      updateFollowPill();
    }
  }

  function flushPendingLines() {
    state.rafScheduled = false;
    if (state.pendingRenderQueue.length === 0) return;

    const batch = state.pendingRenderQueue;
    state.pendingRenderQueue = [];

    const vp = $('log-viewport');
    const emptyHint = vp.querySelector('.log-empty-hint');

    const frag = doc.createDocumentFragment();
    let appended = 0;
    for (const entry of batch) {
      if (entry.seq <= state.clearedUpToSeq) continue;
      const evalRes = evaluateEntryMatch(entry);
      if (appendMatchedEntry(frag, entry, evalRes)) {
        appended++;
      }
    }

    if (appended > 0) {
      if (emptyHint) emptyHint.remove();
      vp.appendChild(frag);

      let prevDomCount = vp.childElementCount;
      while (vp.childElementCount > MAX_CLIENT_LINES) {
        const first = vp.firstElementChild;
        if (!first) break;
        first.remove();
        if (vp.childElementCount >= prevDomCount) break;
        prevDomCount = vp.childElementCount;
      }
    }

    renderFilterCounter();

    if (state.following) {
      vp.scrollTop = vp.scrollHeight;
    } else if (appended > 0) {
      state.scrolledUnreadCount += appended;
      updateFollowPill();
    }
  }

  function enqueueLines(newEntries) {
    if (!Array.isArray(newEntries) || newEntries.length === 0) return;

    let lastKnownSeq = state.lines.length > 0 ? state.lines[state.lines.length - 1].seq : 0;
    for (const raw of newEntries) {
      if (raw.seq <= lastKnownSeq) continue;
      lastKnownSeq = raw.seq;
      const entry = {
        ...raw,
        plainText: stripAnsi(raw.text),
        _matched: false,
      };
      if (entry.seq > state.clearedUpToSeq) {
        entry._matched = Boolean(evaluateEntryMatch(entry).matched);
        state.filterTotalPool++;
        if (entry._matched) {
          state.filterMatchCount++;
        }
      }
      state.lines.push(entry);
      state.pendingRenderQueue.push(entry);
    }

    if (state.lines.length > MAX_CLIENT_LINES) {
      const evicted = state.lines.splice(0, state.lines.length - MAX_CLIENT_LINES);
      for (const item of evicted) {
        if (item.seq > state.clearedUpToSeq) {
          state.filterTotalPool = Math.max(0, state.filterTotalPool - 1);
          if (item._matched) {
            state.filterMatchCount = Math.max(0, state.filterMatchCount - 1);
          }
        }
      }
    }

    if (!state.rafScheduled && state.pendingRenderQueue.length > 0) {
      state.rafScheduled = true;
      raf(flushPendingLines);
    }
  }

  return {
    updateFollowPill,
    scrollToBottom,
    renderFullViewport,
    flushPendingLines,
    enqueueLines,
  };
}
