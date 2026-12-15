(() => {
  'use strict';

  // =========================================================================
  // 0. Exact Mirror of src/core/tokenizer.ts (tested for 100% parity)
  // =========================================================================
  const CJK_CHAR_RE = /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
  const TOKEN_SEGMENT_RE =
    /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+|[A-Za-z0-9_]+|\r?\n|[ \t]+|[^\sA-Za-z0-9_\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+/g;

  function splitIdentifierParts(word) {
    const parts = [];
    for (const seg of word.split('_')) {
      if (seg.length === 0) continue;
      const camelSplit = seg
        .replace(/([a-z0-9])([A-Z])/g, '$1\0$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1\0$2');
      for (const sub of camelSplit.split('\0')) {
        if (sub.length > 0) parts.push(sub);
      }
    }
    return parts.length > 0 ? parts : [word];
  }

  function countPunctuationCluster(cluster, conservative) {
    if (cluster.length === 0) return 0;
    let count = 0;
    let i = 0;
    while (i < cluster.length) {
      const ch = cluster[i];
      let j = i + 1;
      while (j < cluster.length && cluster[j] === ch) {
        j += 1;
      }
      const runLen = j - i;
      count += conservative ? Math.ceil(runLen / 2) : Math.ceil(runLen / 3);
      i = j;
    }
    return count;
  }

  function countBpeApproxTokens(text) {
    if (!text || text.length === 0) return 0;
    let tokens = 0;
    const matches = text.match(TOKEN_SEGMENT_RE);
    if (!matches) return 0;

    for (const seg of matches) {
      const first = seg[0];
      if (seg === '\n' || seg === '\r\n') {
        tokens += 1;
      } else if (first === ' ' || first === '\t') {
        if (seg.length > 4) {
          tokens += Math.floor(seg.length / 4);
        }
      } else if (CJK_CHAR_RE.test(first)) {
        tokens += Math.ceil(seg.length * 1.5);
      } else if (/^[A-Za-z0-9_]+$/.test(seg)) {
        const parts = splitIdentifierParts(seg);
        for (const part of parts) {
          tokens += Math.max(1, Math.ceil(part.length / 4));
        }
      } else {
        tokens += countPunctuationCluster(seg, false);
      }
    }
    return tokens;
  }

  function countConservativeTokens(text) {
    if (!text || text.length === 0) return 0;
    let tokens = 0;
    const matches = text.match(TOKEN_SEGMENT_RE);
    if (!matches) return 0;

    for (const seg of matches) {
      const first = seg[0];
      if (seg === '\n' || seg === '\r\n') {
        tokens += 1;
      } else if (first === ' ' || first === '\t') {
        if (seg.length > 3) {
          tokens += Math.floor(seg.length / 3);
        }
      } else if (CJK_CHAR_RE.test(first)) {
        tokens += seg.length * 2;
      } else if (/^[A-Za-z0-9_]+$/.test(seg)) {
        const subParts = seg.split(/(_)/);
        for (const part of subParts) {
          if (part.length === 0) continue;
          if (part === '_') {
            tokens += 1;
          } else {
            const camelParts = splitIdentifierParts(part);
            for (const cp of camelParts) {
              tokens += Math.max(1, Math.ceil(cp.length / 3));
            }
          }
        }
      } else {
        tokens += countPunctuationCluster(seg, true);
      }
    }
    return tokens;
  }

  function countTokens(text) {
    const bpeApprox = countBpeApproxTokens(text);
    const conservative = countConservativeTokens(text);
    return {
      tokens: Math.max(bpeApprox, conservative),
      bpeApprox,
      conservative
    };
  }

  function adjustSurrogateBoundary(text, idx) {
    if (idx <= 0 || idx >= text.length) return idx;
    const prevCode = text.charCodeAt(idx - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      return idx - 1;
    }
    return idx;
  }

  function truncateToTokenBudget(text, maxTokens, suffix = '...') {
    if (maxTokens <= 0 || !text) return '';
    if (countTokens(text).tokens <= maxTokens) return text;
    let effectiveSuffix = '';
    if (suffix.length > 0 && countTokens(suffix).tokens <= maxTokens) {
      effectiveSuffix = suffix;
    } else if (countTokens('...').tokens <= maxTokens) {
      effectiveSuffix = '...';
    }
    let lo = 0;
    let hi = text.length;
    let best = 0;
    while (lo <= hi) {
      const midRaw = (lo + hi) >>> 1;
      const mid = adjustSurrogateBoundary(text, midRaw);
      const candidate = text.slice(0, mid) + effectiveSuffix;
      if (countTokens(candidate).tokens <= maxTokens) {
        best = mid;
        lo = midRaw + 1;
      } else {
        hi = midRaw - 1;
      }
    }
    if (best === 0 && effectiveSuffix.length > 0) {
      effectiveSuffix = '';
      lo = 0;
      hi = text.length;
      while (lo <= hi) {
        const midRaw = (lo + hi) >>> 1;
        const mid = adjustSurrogateBoundary(text, midRaw);
        if (countTokens(text.slice(0, mid)).tokens <= maxTokens) {
          best = mid;
          lo = midRaw + 1;
        } else {
          hi = midRaw - 1;
        }
      }
    }
    if (best === 0) return '';
    let result = text.slice(0, best).trimEnd() + effectiveSuffix;
    while (result.length > 0 && countTokens(result).tokens > maxTokens) {
      best = adjustSurrogateBoundary(text, Math.max(0, best - 1));
      if (best === 0) return '';
      result = text.slice(0, best).trimEnd() + effectiveSuffix;
    }
    return result;
  }

  // Expose tokenizer for automated Node parity tests when loaded outside DOM
  if (typeof globalThis !== 'undefined') {
    globalThis.__memlockPlaygroundTokenizer = {
      countBpeApproxTokens,
      countConservativeTokens,
      countTokens,
      truncateToTokenBudget
    };
  }

  if (typeof document === 'undefined') return;

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // --- Theme toggle ---
  const themeBtn = document.getElementById('theme-toggle');
  const themes = ['auto', 'light', 'dark'];
  let themeIdx = 0;
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      themeIdx = (themeIdx + 1) % themes.length;
      const t = themes[themeIdx];
      if (t === 'auto') {
        document.documentElement.removeAttribute('data-theme');
        themeBtn.textContent = 'Theme: Auto';
      } else {
        document.documentElement.setAttribute('data-theme', t);
        themeBtn.textContent = `Theme: ${t[0].toUpperCase()}${t.slice(1)}`;
      }
    });
  }

  // --- Copy quickstart ---
  const copyQuickstart = document.getElementById('copy-quickstart');
  if (copyQuickstart) {
    copyQuickstart.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText('npx memlock init --import');
        copyQuickstart.textContent = 'Copied!';
        setTimeout(() => {
          copyQuickstart.textContent = 'Copy command';
        }, 1500);
      } catch {
        copyQuickstart.textContent = 'npx memlock init --import';
      }
    });
  }

  // --- Tab switching ---
  const tabBtns = document.querySelectorAll('.tab-btn');
  const tabPanels = document.querySelectorAll('.tab-panel');
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-tab');
      tabBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      tabPanels.forEach((p) => {
        p.classList.toggle('active', p.id === `tab-${target}`);
      });
    });
  });

  // =========================================================================
  // 1. 200k /compact Catastrophe Simulator & Live 4-Tier Recall Demo
  // =========================================================================
  const SIM_CYCLES = [
    {
      tokensLabel: '0k tokens',
      event: 'Session starts. Goal + initial NEVER guardrails and symbols are pinned on branch main.',
      stdTokens: 112,
      stdStatus: 'HEALTHY (pre-compact)',
      stdBadgeClass: 'brand-tag',
      stdItems: [
        { text: 'NEVER add third-party runtime dependencies in package.json', tag: 'IN CONTEXT', cls: 'locked' },
        { text: 'FORBIDDEN to weaken legacy_hmac_verify() timingSafeEqual check', tag: 'IN CONTEXT', cls: 'locked' },
        { text: 'Session nonce window uses legacy 900s soft-expiry grace period', tag: 'ACTIVE', cls: 'locked' },
        { text: 'Preserve C++ ABI, C# bindings, foo.bar(), and @types/node', tag: 'IN CONTEXT', cls: 'locked' }
      ],
      mlLines: [
        '[MEMLOCK ANCHOR | b:main | h:21a8c4e0 | c:none]',
        'G: Harden zero-dep stdio MCP & WAL engine',
        'R: NEVER add third-party runtime dependencies; FORBIDDEN to weaken legacy_hmac_verify() timingSafeEqual; Session nonce window uses 900s soft-expiry',
        'A: Preserve C++ ABI, C# bindings, foo.bar(), @types/node'
      ],
      mlNote: '4 active items pinned in SQLite WAL + FTS5 + Trigram. Zero compaction overhead yet.'
    },
    {
      tokensLabel: '40k tokens',
      event: 'Cycle 1 /compact fires after 40k tokens of tsc/audit logs. CJK deadlock rule added on main.',
      stdTokens: 288,
      stdStatus: 'OVER 280t (288t)',
      stdBadgeClass: 'brand-tag warn',
      stdItems: [
        { text: 'NEVER add third-party runtime dependencies in package.json', tag: 'KEPT', cls: 'locked' },
        { text: 'FORBIDDEN to weaken legacy_hmac_verify() timingSafeEqual check', tag: 'KEPT', cls: 'locked' },
        { text: '严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务', tag: 'KEPT', cls: 'locked' },
        { text: 'Preserve C++ ABI, C# bindings, foo.bar(), and @types/node', tag: 'TRUNCATED', cls: 'drifted' }
      ],
      mlLines: [
        '[MEMLOCK ANCHOR | b:main | h:44f0d9a1 | c:44f0d9a1]',
        'G: Harden zero-dep stdio MCP & WAL engine',
        'R: NEVER add third-party runtime dependencies; FORBIDDEN to weaken legacy_hmac_verify() timingSafeEqual; 严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务; Session nonce window uses 900s soft-expiry',
        'A: Preserve C++ ABI, C# bindings, foo.bar(), @types/node'
      ],
      mlNote: 'PreCompact hook checkpoints DAG. Negative guardrails sorted first; all 5 items fit strictly <= 280t.'
    },
    {
      tokensLabel: '80k tokens',
      event: 'Cycle 2 /compact fires. Developer experiments on branch feat-exp (allowing debug port 9999).',
      stdTokens: 344,
      stdStatus: 'BRANCH LEAK · 344t',
      stdBadgeClass: 'brand-tag danger',
      stdItems: [
        { text: 'NEVER bind unauthenticated localhost HTTP port', tag: 'KEPT', cls: 'locked' },
        { text: '[branch=feat-exp] Allow localhost HTTP debug port 9999', tag: 'BRANCH LEAK', cls: 'dropped' },
        { text: 'Preserve C++ ABI, C# bindings, foo.bar(), @types/node', tag: 'DROPPED (FIFO)', cls: 'dropped' },
        { text: '严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务', tag: 'KEPT', cls: 'locked' }
      ],
      mlLines: [
        '[MEMLOCK ANCHOR | b:main | h:62e7b11c | c:62e7b11c]',
        'G: Harden zero-dep stdio MCP & WAL engine',
        'R: NEVER bind unauthenticated localhost HTTP port; NEVER add third-party runtime dependencies; FORBIDDEN to weaken legacy_hmac_verify() timingSafeEqual; 严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务',
        'A: Preserve C++ ABI, C# bindings, foo.bar(), @types/node'
      ],
      mlNote: 'active_state is keyed by (branch, state_key): feat-exp port 9999 stays 100% isolated from main!'
    },
    {
      tokensLabel: '120k tokens',
      event: 'Cycle 3 /compact fires. Nonce policy is OVERRIDDEN from 900s soft-expiry -> strict-120s hard TTL.',
      stdTokens: 392,
      stdStatus: 'STALE OVERRIDE LEAK',
      stdBadgeClass: 'brand-tag danger',
      stdItems: [
        { text: 'Session nonce window uses legacy 900s soft-expiry grace period', tag: 'STALE LEAK', cls: 'dropped' },
        { text: 'Enforce strict-120s hard nonce TTL with single-use replay rejection', tag: 'CONFLICTS W/ STALE', cls: 'drifted' },
        { text: '[branch=feat-exp] Allow localhost HTTP debug port 9999', tag: 'BRANCH LEAK', cls: 'dropped' },
        { text: 'Preserve C++ ABI, C# bindings, foo.bar(), @types/node', tag: 'DROPPED', cls: 'dropped' }
      ],
      mlLines: [
        '[MEMLOCK ANCHOR | b:main | h:89c2e30b | c:89c2e30b]',
        'G: Harden zero-dep stdio MCP & WAL engine',
        'R: NEVER bind unauthenticated localhost HTTP port; NEVER add third-party runtime dependencies; FORBIDDEN to weaken legacy_hmac_verify() timingSafeEqual; 严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务; Enforce strict-120s hard nonce TTL',
        '[+1A omitted -> memlock_recall]'
      ],
      mlNote: 'LWW replaces 900s -> strict-120s AND sets superseded_by on the 900s node so store.recall() never returns stale rules.'
    },
    {
      tokensLabel: '160k tokens',
      event: 'Cycle 4 /compact fires. Keyless XML-fallback rule explicitly replaced via --supersedes -> HTTP 415.',
      stdTokens: 421,
      stdStatus: 'DRIFTING · 421t',
      stdBadgeClass: 'brand-tag danger',
      stdItems: [
        { text: 'Allow legacy XML-fallback-mode payloads for SOAP clients', tag: 'STALE LEAK', cls: 'dropped' },
        { text: 'FORBIDDEN to accept XML payloads; reject with HTTP 415', tag: 'CONFLICTS W/ STALE', cls: 'drifted' },
        { text: 'NEVER add third-party runtime dependencies in package.json', tag: 'EVICTED (FIFO)', cls: 'dropped' },
        { text: 'Preserve C++ ABI, C# bindings, foo.bar(), @types/node', tag: 'DROPPED', cls: 'dropped' }
      ],
      mlLines: [
        '[MEMLOCK ANCHOR | b:main | h:b31a7d94 | c:b31a7d94]',
        'G: Harden zero-dep stdio MCP & WAL engine',
        'R: NEVER bind localhost HTTP port; NEVER add third-party runtime dependencies; FORBIDDEN to weaken legacy_hmac_verify(); FORBIDDEN to accept XML payloads (HTTP 415); Enforce strict-120s hard nonce TTL',
        'X: DO NOT accept unsigned header fallback',
        'T: Verify 10k verifyIntegrity < 50ms',
        '[+2R +1A omitted -> memlock_recall]'
      ],
      mlNote: '2-pass tier reservation protects Goal, top NEVER rules, Dead-end, and Todo inside <=280t with compact overflow trailer.'
    },
    {
      tokensLabel: '200k tokens',
      event: 'Cycle 5 /compact complete (200,000 tokens). Compare final retention across 146 real benchmark probes!',
      stdTokens: 438,
      stdStatus: '13.7% DRIFT · 438t',
      stdBadgeClass: 'brand-tag danger',
      stdItems: [
        { text: 'NEVER add third-party runtime dependencies in package.json', tag: 'EVICTED', cls: 'dropped' },
        { text: 'Session nonce 900s soft-expiry + strict-120s TTL both in prose', tag: 'CONTRADICTION', cls: 'dropped' },
        { text: '[branch=feat-exp] localhost debug port 9999 leaked into main', tag: 'BRANCH LEAK', cls: 'dropped' },
        { text: 'C++, C#, foo.bar(), @types/node & 严禁数据库锁死 details', tag: 'LOST / TRUNCATED', cls: 'dropped' }
      ],
      mlLines: [
        '[MEMLOCK ANCHOR | b:main | h:f70c9a21 | c:f70c9a21]',
        'G: Harden zero-dep stdio MCP & WAL engine',
        'R: NEVER bind localhost HTTP port; NEVER add third-party runtime dependencies; FORBIDDEN to weaken legacy_hmac_verify(); FORBIDDEN to accept XML payloads (HTTP 415); Enforce strict-120s hard nonce TTL',
        'X: DO NOT accept unsigned header fallback',
        'T: Verify 10k verifyIntegrity < 50ms',
        '[+2R +1A omitted -> memlock_recall]'
      ],
      mlNote: 'Result across 4 domains (146 probes, zero label peeking): memlock 100.00% retention, 0.00% silent drift, 276/280 max tokens!'
    }
  ];

  let simPlayTimer = null;

  function renderSimCycle(idx) {
    const c = SIM_CYCLES[idx] || SIM_CYCLES[0];
    document.getElementById('sim-cycle-badge').textContent = `Cycle ${idx} · ${c.tokensLabel}`;
    document.getElementById('sim-event-banner').textContent = c.event;

    const stdBadge = document.getElementById('sim-std-badge');
    stdBadge.textContent = c.stdStatus;
    stdBadge.className = c.stdBadgeClass;

    document.getElementById('sim-std-list').innerHTML = c.stdItems
      .map(
        (item) => `
      <div class="sim-item ${item.cls}">
        <span>${escapeHtml(item.text)}</span>
        <span class="brand-tag ${item.cls === 'dropped' ? 'danger' : item.cls === 'drifted' ? 'warn' : ''}">${escapeHtml(item.tag)}</span>
      </div>
    `
      )
      .join('');

    const mlText = c.mlLines.join('\n');
    const tok = countTokens(mlText).tokens;
    const mlBadge = document.getElementById('sim-ml-badge');
    mlBadge.textContent = `LOCKED · ${tok}/280t`;
    mlBadge.className = tok <= 280 ? 'brand-tag' : 'brand-tag danger';
    document.getElementById('sim-ml-anchor').textContent = mlText;
    document.getElementById('sim-ml-notes').textContent = c.mlNote;
  }

  const simSlider = document.getElementById('sim-slider');
  if (simSlider) {
    simSlider.addEventListener('input', () => {
      if (simPlayTimer) {
        clearInterval(simPlayTimer);
        simPlayTimer = null;
        document.getElementById('sim-play-btn').textContent = 'Auto-Play 0k -> 200k';
      }
      renderSimCycle(Number(simSlider.value));
    });
    renderSimCycle(Number(simSlider.value));
  }

  const simPlayBtn = document.getElementById('sim-play-btn');
  if (simPlayBtn) {
    simPlayBtn.addEventListener('click', () => {
      if (simPlayTimer) {
        clearInterval(simPlayTimer);
        simPlayTimer = null;
        simPlayBtn.textContent = 'Auto-Play 0k -> 200k';
        return;
      }
      let step = 0;
      simSlider.value = '0';
      renderSimCycle(0);
      simPlayBtn.textContent = 'Stop Auto-Play';
      simPlayTimer = setInterval(() => {
        step += 1;
        if (step >= SIM_CYCLES.length) {
          clearInterval(simPlayTimer);
          simPlayTimer = null;
          simPlayBtn.textContent = 'Auto-Play 0k -> 200k';
          return;
        }
        simSlider.value = String(step);
        renderSimCycle(step);
      }, 1300);
    });
  }

  // Live 4-Tier Recall Demo Corpus (mirrors real memlock store behavior)
  const DEMO_RECALL_CORPUS = [
    {
      seq: 1,
      id: '9a4e10b2',
      kind: 'rule',
      key: 'ts-zero-deps',
      content: 'NEVER add third-party runtime dependencies in package.json; dependencies must stay empty',
      superseded: false
    },
    {
      seq: 2,
      id: 'c72f81d0',
      kind: 'rule',
      key: 'auth-hmac',
      content: 'FORBIDDEN to weaken or bypass legacy_hmac_verify() constant-time timingSafeEqual check',
      superseded: false
    },
    {
      seq: 3,
      id: '4f18e9a3',
      kind: 'anchor',
      key: 'cpp-foo-abi',
      content: 'Bridge adapter must preserve foo.bar() call signature and C++ N-API ABI shim',
      superseded: false
    },
    {
      seq: 4,
      id: '6b92d41e',
      kind: 'anchor',
      key: 'csharp-types',
      content: 'Maintain C# interop bindings and @types/node declaration compatibility across builds',
      superseded: false
    },
    {
      seq: 5,
      id: 'e103c55a',
      kind: 'rule',
      key: 'wal-cjk-lock',
      content: '严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务并触发退避重试',
      superseded: false
    },
    {
      seq: 6,
      id: '1d08a40f',
      kind: 'rule',
      key: 'auth-nonce-ttl',
      content: 'Session nonce window uses legacy 900s soft-expiry grace period',
      superseded: true,
      supersededBy: '8b44c912'
    },
    {
      seq: 7,
      id: '8b44c912',
      kind: 'rule',
      key: 'auth-nonce-ttl',
      content: 'Enforce strict-120s hard nonce TTL with immediate single-use replay rejection (Session nonce window expiry)',
      superseded: false
    }
  ];

  const DEMO_SYNONYMS = [
    ['never', 'forbid', 'forbidden', 'prohibit', 'disallow', 'ban'],
    ['deps', 'dependency', 'dependencies', 'package', 'packages', 'library', 'libraries', 'npm'],
    ['skip', 'bypass', 'ignore', 'disable', 'weaken', 'omit'],
    ['signature', 'hmac', 'auth', 'token', 'verify', 'timingsafeequal'],
    ['validation', 'validate', 'validator', 'verify', 'check', 'middleware'],
    ['lock', 'deadlock', 'busy', '锁死', '死锁']
  ];

  function demoRecall(query, includeSuperseded) {
    const q = (query || '').trim();
    if (!q) return [];
    const qLower = q.toLowerCase();
    const hasPunct = /(?:[+./:()[\]*#@$=?&|!<>~%^'"\\]|(?:^|\s)-|--)/.test(q);
    const hasCjk = /[\u3400-\u9FFF]/.test(q);
    const pool = DEMO_RECALL_CORPUS.filter((n) => includeSuperseded || !n.superseded);
    const results = [];

    for (const node of pool) {
      const hay = `${node.content} ${node.key}`.toLowerCase();
      if (hasPunct) {
        const terms = qLower.split(/\s+/).filter(Boolean);
        if (terms.every((t) => hay.includes(t))) {
          results.push({ node, mode: terms.some((t) => t.length >= 3) ? 'fts5-trigram' : 'literal-symbol', score: 520 });
          continue;
        }
      }
      if (hasCjk) {
        const cjkChars = Array.from(new Set(q.match(/[\u3400-\u9FFF]/g) || []));
        if (cjkChars.length > 0 && cjkChars.every((ch) => node.content.includes(ch))) {
          results.push({ node, mode: 'fts5-cjk-bigram', score: 480 });
          continue;
        }
      }
      const tokens = (qLower.match(/[a-z0-9_]+/g) || []).filter((t) => t.length >= 2);
      if (tokens.length > 0 && tokens.every((t) => hay.includes(t))) {
        results.push({ node, mode: 'fts5-tokens', score: 240 });
        continue;
      }
      // Deterministic synonym fallback
      if (tokens.length > 0) {
        let matchedGroups = 0;
        let mappedTokens = 0;
        for (const tok of tokens) {
          const group = DEMO_SYNONYMS.find((g) => g.includes(tok));
          if (!group) continue;
          mappedTokens += 1;
          if (group.some((syn) => hay.includes(syn))) {
            matchedGroups += 1;
          }
        }
        if (mappedTokens >= 2 && matchedGroups === mappedTokens) {
          results.push({ node, mode: 'synonym-fallback', score: 130 });
        }
      }
    }

    return results.sort((a, b) => b.score - a.score);
  }

  function renderRecallDemo() {
    const input = document.getElementById('recall-demo-input');
    const incSup = document.getElementById('recall-include-superseded');
    const out = document.getElementById('recall-demo-output');
    if (!input || !out) return;
    const hits = demoRecall(input.value, Boolean(incSup && incSup.checked));
    if (hits.length === 0) {
      out.innerHTML = `<p class="muted">No active matches for <code>${escapeHtml(input.value)}</code>.</p>`;
      return;
    }
    out.innerHTML = hits
      .map(
        (h) => `
      <div class="recall-result-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
          <span class="mono"><strong>[${h.node.seq}] ${h.node.id}</strong> · ${h.node.kind} · key=${escapeHtml(h.node.key)}</span>
          <div style="display:flex;gap:6px;">
            <span class="brand-tag info">${escapeHtml(h.mode)}</span>
            ${h.node.superseded ? `<span class="brand-tag danger">SUPERSEDED -&gt; ${escapeHtml(h.node.supersededBy)}</span>` : '<span class="brand-tag">ACTIVE</span>'}
          </div>
        </div>
        <div class="mono">${escapeHtml(h.node.content)}</div>
      </div>
    `
      )
      .join('');
  }

  document.querySelectorAll('#recall-demo-chips [data-recall-q]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('recall-demo-input').value = btn.getAttribute('data-recall-q');
      renderRecallDemo();
    });
  });
  const recallInput = document.getElementById('recall-demo-input');
  const recallIncSup = document.getElementById('recall-include-superseded');
  if (recallInput) recallInput.addEventListener('input', renderRecallDemo);
  if (recallIncSup) recallIncSup.addEventListener('change', renderRecallDemo);
  renderRecallDemo();

  // =========================================================================
  // 2. <=280 Tail-Anchor Compiler (2-Pass Tier Reservation + Overflow Trailer)
  // =========================================================================
  const NEGATION_RE = /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|PROHIBITED)\b|禁止|严禁|绝不|不得/i;

  function renderLedgerLines(header, tiers, trailer) {
    const lines = [header];
    for (const t of tiers) {
      if (t.packed.length > 0) lines.push(`${t.prefix}: ${t.packed.join('; ')}`);
    }
    if (trailer) lines.push(trailer);
    return lines.join('\n');
  }

  function formatOverflowTrailer(tiers) {
    const parts = [];
    for (const t of tiers) {
      const rem = t.items.length - t.nextIdx;
      if (rem > 0) parts.push(`+${rem}${t.prefix}`);
    }
    return parts.length > 0 ? `[${parts.join(' ')} omitted -> memlock_recall]` : null;
  }

  function compileAnchorPreview() {
    const rawBranch = (document.getElementById('anchor-branch').value || 'main').trim() || 'main';
    const branch24 = rawBranch.length <= 24 ? rawBranch : `${rawBranch.slice(0, 21)}...`;
    const cap = Math.min(280, Math.max(0, Number(document.getElementById('anchor-budget').value || 280)));
    document.getElementById('budget-val').textContent = String(cap);
    document.getElementById('anchor-token-cap').textContent = String(cap);

    const parseLines = (id) =>
      (document.getElementById(id).value || '')
        .split(/\r?\n/)
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

    const goal = (document.getElementById('anchor-goal').value || '').replace(/\s+/g, ' ').trim();
    const rules = parseLines('anchor-rules').sort((a, b) => {
      const aNeg = NEGATION_RE.test(a) ? 1 : 0;
      const bNeg = NEGATION_RE.test(b) ? 1 : 0;
      return bNeg - aNeg;
    });
    const deadends = parseLines('anchor-deadends');
    const todos = parseLines('anchor-todos');
    const anchors = parseLines('anchor-anchors');

    const header = `[MEMLOCK ANCHOR | b:${branch24} | h:9f4a21c8 | c:e27b4d10]`;
    const counts = { goals: 0, rules: 0, deadends: 0, todos: 0, anchors: 0, truncatedItems: 0, omittedItems: 0 };

    if (countTokens(header).tokens > cap) {
      const trimmed = truncateToTokenBudget(header, cap, '');
      counts.omittedItems = (goal ? 1 : 0) + rules.length + deadends.length + todos.length + anchors.length;
      renderAnchorResult(trimmed, cap, counts);
      return;
    }

    const tiers = [
      { prefix: 'G', key: 'goals', items: goal ? [goal] : [], packed: [], nextIdx: 0, truncated: false },
      { prefix: 'R', key: 'rules', items: rules, packed: [], nextIdx: 0, truncated: false },
      { prefix: 'X', key: 'deadends', items: deadends, packed: [], nextIdx: 0, truncated: false },
      { prefix: 'T', key: 'todos', items: todos, packed: [], nextIdx: 0, truncated: false },
      { prefix: 'A', key: 'anchors', items: anchors, packed: [], nextIdx: 0, truncated: false }
    ];

    const fullLines = [header];
    for (const t of tiers) {
      if (t.items.length > 0) fullLines.push(`${t.prefix}: ${t.items.join('; ')}`);
    }
    const fullText = fullLines.join('\n');
    if (countTokens(fullText).tokens <= cap) {
      for (const t of tiers) counts[t.key] = t.items.length;
      renderAnchorResult(fullText, cap, counts);
      return;
    }

    const reserveTrailer = '[+99R +99X +99T +99A omitted -> memlock_recall]';
    const trailerFits = countTokens(`${header}\n${reserveTrailer}`).tokens <= cap;

    const tryTruncate = (tier, text, budgetCap, activeTrailer) => {
      for (const suffix of ['... [+9f4a21c8]', '...']) {
        let lo = 1;
        let hi = text.length;
        let best = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const piece = text.slice(0, mid).trimEnd() + suffix;
          tier.packed.push(piece);
          const ok = countTokens(renderLedgerLines(header, tiers, activeTrailer)).tokens <= budgetCap;
          tier.packed.pop();
          if (ok) {
            best = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best >= 1) return text.slice(0, best).trimEnd() + suffix;
      }
      return null;
    };

    const tryPackNext = (tier, budgetCap, allowTruncate, useReserve) => {
      if (tier.nextIdx >= tier.items.length) return false;
      const item = tier.items[tier.nextIdx];
      const hasRem = tiers.some((t) => (t === tier ? t.items.length - (t.nextIdx + 1) > 0 : t.items.length - t.nextIdx > 0));
      const activeTrailer = useReserve && trailerFits && hasRem ? reserveTrailer : null;
      tier.packed.push(item);
      if (countTokens(renderLedgerLines(header, tiers, activeTrailer)).tokens <= budgetCap) {
        tier.nextIdx += 1;
        counts[tier.key] += 1;
        return true;
      }
      tier.packed.pop();
      if (allowTruncate) {
        const tr = tryTruncate(tier, item, budgetCap, useReserve && trailerFits ? reserveTrailer : null);
        if (tr) {
          tier.packed.push(tr);
          tier.nextIdx += 1;
          tier.truncated = true;
          counts[tier.key] += 1;
          counts.truncatedItems += 1;
          return true;
        }
      }
      return false;
    };

    if (cap >= 110) {
      const curTok = () => countTokens(renderLedgerLines(header, tiers, trailerFits ? reserveTrailer : null)).tokens;
      const remTok = () => Math.max(0, cap - curTok());
      const [gT, rT, xT, tT, aT] = tiers;
      const lowerReserve = (xT.items.length > 0 ? 30 : 0) + (tT.items.length > 0 ? 30 : 0);

      if (gT.items.length > 0) {
        tryPackNext(gT, Math.min(cap, curTok() + Math.max(24, remTok() - lowerReserve - (rT.items.length > 0 ? 50 : 0))), true, true);
      }
      if (rT.items.length > 0) {
        const rCap = Math.max(curTok() + 24, cap - lowerReserve);
        if (tryPackNext(rT, rCap, true, true) && !rT.truncated) {
          tryPackNext(rT, rCap, false, true);
        }
      }
      if (xT.items.length > 0) {
        tryPackNext(xT, Math.max(curTok() + 18, cap - (tT.items.length > 0 ? 30 : 0)), true, true);
      }
      if (tT.items.length > 0) {
        tryPackNext(tT, cap, true, true);
      }
      if (aT.items.length > 0) {
        tryPackNext(aT, cap, false, true);
      }
      for (const tier of tiers) {
        if (tier.truncated) continue;
        while (tier.nextIdx < tier.items.length) {
          if (!tryPackNext(tier, cap, true, true) || tier.truncated) break;
        }
      }
    } else {
      for (const tier of tiers) {
        while (tier.nextIdx < tier.items.length) {
          if (!tryPackNext(tier, cap, true, false) || tier.truncated) break;
        }
      }
    }

    for (const tier of tiers) {
      counts.omittedItems += Math.max(0, tier.items.length - tier.nextIdx);
    }

    let trailer = formatOverflowTrailer(tiers);
    let finalText = renderLedgerLines(header, tiers, trailer);
    if (countTokens(finalText).tokens > cap) {
      finalText = renderLedgerLines(header, tiers, null);
    }
    if (countTokens(finalText).tokens > cap) {
      finalText = truncateToTokenBudget(finalText, cap, '');
    }
    renderAnchorResult(finalText, cap, counts);
  }

  function renderAnchorResult(text, cap, counts) {
    const measured = countTokens(text);
    document.getElementById('anchor-output').textContent = text;
    document.getElementById('anchor-token-total').textContent = String(measured.tokens);
    document.getElementById('stat-bpe').textContent = String(measured.bpeApprox);
    document.getElementById('stat-cons').textContent = String(measured.conservative);
    document.getElementById('stat-trunc').textContent = String(counts.truncatedItems);
    document.getElementById('stat-omit').textContent = String(counts.omittedItems);

    const pct = cap > 0 ? Math.min(100, (measured.tokens / cap) * 100) : 0;
    const isCompliant = measured.tokens <= 280 && measured.tokens <= cap;
    const fill = document.getElementById('anchor-meter-fill');
    fill.style.width = `${pct.toFixed(1)}%`;
    // Green whenever compliant <= cap <= 280; danger ONLY if over budget
    fill.classList.toggle('danger', !isCompliant);

    const badge = document.getElementById('anchor-status-badge');
    badge.textContent = isCompliant ? 'COMPLIANT <= 280' : 'OVER BUDGET';
    badge.className = isCompliant ? 'brand-tag' : 'brand-tag danger';

    document.getElementById('section-counts-line').textContent =
      `Sections packed — Goals: ${counts.goals}, Rules: ${counts.rules}, Dead-ends: ${counts.deadends}, Todos: ${counts.todos}, Anchors: ${counts.anchors}`;
  }

  ['anchor-branch', 'anchor-budget', 'anchor-goal', 'anchor-rules', 'anchor-deadends', 'anchor-todos', 'anchor-anchors'].forEach(
    (id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', compileAnchorPreview);
    }
  );

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-preset');
      if (p === 'sprint') {
        document.getElementById('anchor-branch').value = 'feat/sqlite-wal-exoskeleton';
        document.getElementById('anchor-budget').value = '280';
        document.getElementById('anchor-goal').value =
          'Deliver zero-dependency cross-agent memlock v1.0 with <1ms recall at 10k nodes and honest 200k benchmark proof';
        document.getElementById('anchor-rules').value =
          'NEVER add runtime npm dependencies (dependencies must stay {})\nNEVER bind TCP/HTTP ports; stdio JSON-RPC 2.0 MCP only\nKeep tail anchor strictly <= 280 tokens under adversarial inputs\nAlways call store.close() in finally before Windows temp cleanup';
        document.getElementById('anchor-deadends').value =
          'Raw FTS5 MATCH throws syntax error on C++ or foo.bar()\nnode:sqlite returns null-prototype rows; avoid row.hasOwnProperty';
        document.getElementById('anchor-todos').value =
          'Run pnpm bench --seed 42 and verify 100% budget compliance\nVerify pnpm lint:privacy zero-PII scan across repo';
        document.getElementById('anchor-anchors').value =
          'src/core/store.ts::sanitizeFtsQuery\nsrc/core/anchor.ts::compileTailAnchor';
      } else if (p === 'fifty') {
        document.getElementById('anchor-branch').value = 'main';
        document.getElementById('anchor-budget').value = '280';
        document.getElementById('anchor-goal').value = 'Ship 50-rule fair anchor without starving dead-ends or todos';
        const fiftyRules = [
          'NEVER bind localhost HTTP ports',
          'FORBIDDEN to weaken timingSafeEqual HMAC check',
          ...Array.from({ length: 48 }, (_, i) => `Rule #${i + 3}: enforce deterministic invariant_${i + 3} across subsystem_${i % 10}`)
        ];
        document.getElementById('anchor-rules').value = fiftyRules.join('\n');
        document.getElementById('anchor-deadends').value =
          'NEVER run 4000 unbatched fsync transactions on NTFS\nAvoid O(N^2) NOT EXISTS scan on memories_fts';
        document.getElementById('anchor-todos').value =
          'Verify 10k verifyIntegrity < 50ms\nPublish verified benchmark snapshot';
        document.getElementById('anchor-anchors').value = 'src/core/anchor.ts::compileTailAnchor';
      } else if (p === 'adversarial') {
        document.getElementById('anchor-branch').value =
          'feature/very-long-branch-name-exceeding-twenty-four-chars-stress-test';
        document.getElementById('anchor-budget').value = '280';
        document.getElementById('anchor-goal').value = '验证 CJK 混合符号约束鉴权与 WAL 锁在 200k 压缩后 100% 存活';
        const bigRule = 'NEVER bypass auth validator on legacy/v1/session::verifyToken() — ' + 'constraint_payload '.repeat(40);
        document.getElementById('anchor-rules').value =
          `${bigRule}\nFORBIDDEN: C++ FFI or external sqlite3 binaries\n严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务`;
        document.getElementById('anchor-deadends').value =
          'Do not rely on chars/4 token estimation for CJK + punctuation';
        document.getElementById('anchor-todos').value = 'Audit 200k trajectory retention across 5 cycles';
        document.getElementById('anchor-anchors').value = 'src/core/tokenizer.ts::countTokens';
      } else if (p === 'tight') {
        document.getElementById('anchor-branch').value = 'hotfix/wal-retry';
        document.getElementById('anchor-budget').value = '140';
        document.getElementById('anchor-goal').value = 'Fix Windows EPERM atomic manifest rename retry';
        document.getElementById('anchor-rules').value =
          'NEVER leave orphaned .tmp files on failed renameSync\nKeep BEGIN IMMEDIATE retry cap at 6 attempts';
        document.getElementById('anchor-deadends').value = 'Unbounded busy loop blocks event loop';
        document.getElementById('anchor-todos').value = 'Add sync.test.ts atomic cleanup test';
        document.getElementById('anchor-anchors').value = 'src/core/sync.ts::writeManifestAtomic';
      }
      compileAnchorPreview();
    });
  });

  const copyAnchorBtn = document.getElementById('copy-anchor');
  if (copyAnchorBtn) {
    copyAnchorBtn.addEventListener('click', async () => {
      const txt = document.getElementById('anchor-output').textContent || '';
      try {
        await navigator.clipboard.writeText(txt);
        copyAnchorBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyAnchorBtn.textContent = 'Copy Ledger';
        }, 1500);
      } catch {
        copyAnchorBtn.textContent = 'Copy failed';
      }
    });
  }

  compileAnchorPreview();

  // =========================================================================
  // 3. Honest 200k Compaction Benchmark Explorer
  // =========================================================================
  const FALLBACK_SNAPSHOT = {
    version: '2.0.0',
    seed: 42,
    targetTokens: 200000,
    compactionIntervalTokens: 40000,
    compactionCyclesPerTrajectory: 5,
    trajectories: 4,
    strategies: [
      {
        strategy: 'sliding-window',
        totalConstraints: 146,
        retainedConstraints: 17,
        constraintRetentionPct: 11.64,
        negativeGuardrailsTotal: 75,
        negativeGuardrailsSurvived: 0,
        negativeGuardrailSurvivalPct: 0,
        adversarialTotal: 48,
        adversarialPassed: 2,
        adversarialPassPct: 4.17,
        silentDriftEvents: 129,
        silentDriftRatePct: 88.36,
        recallLatencyP50Ms: 0.012,
        recallLatencyP99Ms: 0.044,
        alwaysOnAnchorTokensMax: 8122,
        maxTotalScoredTokens: 8122,
        anchorTokensMax: 8122,
        anchorBudgetCompliancePct: 0
      },
      {
        strategy: 'rolling-summary',
        totalConstraints: 146,
        retainedConstraints: 126,
        constraintRetentionPct: 86.3,
        negativeGuardrailsTotal: 75,
        negativeGuardrailsSurvived: 69,
        negativeGuardrailSurvivalPct: 92,
        adversarialTotal: 48,
        adversarialPassed: 28,
        adversarialPassPct: 58.33,
        silentDriftEvents: 20,
        silentDriftRatePct: 13.7,
        recallLatencyP50Ms: 0.002,
        recallLatencyP99Ms: 0.019,
        alwaysOnAnchorTokensMax: 438,
        maxTotalScoredTokens: 1638,
        anchorTokensMax: 438,
        anchorBudgetCompliancePct: 30
      },
      {
        strategy: 'extractive-rule-summary',
        totalConstraints: 146,
        retainedConstraints: 105,
        constraintRetentionPct: 71.92,
        negativeGuardrailsTotal: 75,
        negativeGuardrailsSurvived: 69,
        negativeGuardrailSurvivalPct: 92,
        adversarialTotal: 48,
        adversarialPassed: 20,
        adversarialPassPct: 41.67,
        silentDriftEvents: 41,
        silentDriftRatePct: 28.08,
        recallLatencyP50Ms: 0.001,
        recallLatencyP99Ms: 0.006,
        alwaysOnAnchorTokensMax: 278,
        maxTotalScoredTokens: 278,
        anchorTokensMax: 278,
        anchorBudgetCompliancePct: 100
      },
      {
        strategy: 'bm25-recency-rag',
        totalConstraints: 146,
        retainedConstraints: 121,
        constraintRetentionPct: 82.88,
        negativeGuardrailsTotal: 75,
        negativeGuardrailsSurvived: 64,
        negativeGuardrailSurvivalPct: 85.33,
        adversarialTotal: 48,
        adversarialPassed: 23,
        adversarialPassPct: 47.92,
        silentDriftEvents: 25,
        silentDriftRatePct: 17.12,
        recallLatencyP50Ms: 0.356,
        recallLatencyP99Ms: 1.774,
        alwaysOnAnchorTokensMax: 0,
        maxTotalScoredTokens: 359,
        anchorTokensMax: 0,
        anchorBudgetCompliancePct: 0
      },
      {
        strategy: 'memlock-exoskeleton',
        totalConstraints: 146,
        retainedConstraints: 146,
        constraintRetentionPct: 100,
        negativeGuardrailsTotal: 75,
        negativeGuardrailsSurvived: 75,
        negativeGuardrailSurvivalPct: 100,
        adversarialTotal: 48,
        adversarialPassed: 48,
        adversarialPassPct: 100,
        silentDriftEvents: 0,
        silentDriftRatePct: 0,
        recallLatencyP50Ms: 0.677,
        recallLatencyP99Ms: 5.649,
        alwaysOnAnchorTokensMax: 276,
        maxTotalScoredTokens: 365,
        anchorTokensMax: 276,
        anchorBudgetCompliancePct: 100
      }
    ],
    scale10k: {
      nodeCount: 10000,
      verifyIntegrityMs: 49.632,
      ftsRecallP50Ms: 1.277,
      ftsRecallP99Ms: 2.932,
      symbolRecallMs: 0.399,
      cjkCompoundRecallMs: 0.503,
      paraphraseRecallMs: 1.026,
      fiftyRuleAnchorTokens: 277,
      fiftyRuleAnchorHasDeadendAndTodo: true
    }
  };

  let currentBench = FALLBACK_SNAPSHOT;

  function renderBench(data) {
    currentBench = data;
    const memlock = data.strategies.find((s) => s.strategy === 'memlock-exoskeleton') || data.strategies[0];
    const summary = document.getElementById('bench-meta');
    summary.textContent = `v${data.version} · Zero Label Peeking · Seed ${data.seed} · ${(data.targetTokens / 1000).toFixed(0)}k tokens (${data.compactionCyclesPerTrajectory} cycles @ ${(data.compactionIntervalTokens / 1000).toFixed(0)}k) · ${data.trajectories} domains`;

    const kpis = document.getElementById('bench-kpis');
    kpis.innerHTML = `
      <div class="kpi-card">
        <div class="muted">Constraint Retention</div>
        <div class="kpi-value kpi-ok">${memlock.constraintRetentionPct.toFixed(1)}%</div>
        <div class="muted">${memlock.retainedConstraints}/${memlock.totalConstraints} probes (0% drift)</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Adversarial Probes</div>
        <div class="kpi-value kpi-ok">${(memlock.adversarialPassPct ?? 100).toFixed(1)}%</div>
        <div class="muted">${memlock.adversarialPassed ?? 48}/${memlock.adversarialTotal ?? 48} overrides/CJK/symbols/branch</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Recall Latency (p50)</div>
        <div class="kpi-value">${memlock.recallLatencyP50Ms.toFixed(2)} ms</div>
        <div class="muted">p99: ${memlock.recallLatencyP99Ms.toFixed(2)} ms (host-dependent)</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Anchor Budget (&lt;=280t)</div>
        <div class="kpi-value kpi-ok">${memlock.anchorBudgetCompliancePct.toFixed(0)}%</div>
        <div class="muted">Max observed: ${memlock.anchorTokensMax} / 280 tok</div>
      </div>
    `;

    const scaleCard = document.getElementById('scale-10k-card');
    if (scaleCard && data.scale10k) {
      const sc = data.scale10k;
      scaleCard.innerHTML = `
        <h3 style="margin-bottom:10px;">10,000-Node Live Scale &amp; 50-Rule Stress Telemetry</h3>
        <div class="grid-5">
          <div class="kpi-card"><div class="muted">verifyIntegrity (10k)</div><div class="kpi-value kpi-ok">${sc.verifyIntegrityMs.toFixed(1)} ms</div><div class="muted">O(N) Int32Array + bitmap</div></div>
          <div class="kpi-card"><div class="muted">FTS5 Recall p50</div><div class="kpi-value kpi-ok">${sc.ftsRecallP50Ms.toFixed(2)} ms</div><div class="muted">p99: ${sc.ftsRecallP99Ms.toFixed(2)} ms @ 10k</div></div>
          <div class="kpi-card"><div class="muted">Symbols (C++/C#)</div><div class="kpi-value kpi-ok">${sc.symbolRecallMs.toFixed(2)} ms</div><div class="muted">Native SQLite Trigram</div></div>
          <div class="kpi-card"><div class="muted">CJK Compound (数据库锁死)</div><div class="kpi-value kpi-ok">${sc.cjkCompoundRecallMs.toFixed(2)} ms</div><div class="muted">Indexed cjk_bigrams</div></div>
          <div class="kpi-card"><div class="muted">50-Rule Anchor</div><div class="kpi-value kpi-ok">${sc.fiftyRuleAnchorTokens}/280t</div><div class="muted">Deadend &amp; Todo preserved: ${sc.fiftyRuleAnchorHasDeadendAndTodo}</div></div>
        </div>
      `;
    }

    renderBenchBars(data);

    const tbody = document.querySelector('#bench-table tbody');
    tbody.innerHTML = data.strategies
      .map(
        (s) => {
          const alwaysOn = s.alwaysOnAnchorTokensMax ?? s.anchorTokensMax;
          const totalScored = s.maxTotalScoredTokens ?? alwaysOn;
          return `
      <tr>
        <td class="mono nowrap"><strong>${escapeHtml(s.strategy)}</strong></td>
        <td class="mono nowrap">${s.constraintRetentionPct.toFixed(2)}% (${s.retainedConstraints}/${s.totalConstraints})</td>
        <td class="mono nowrap">${s.negativeGuardrailSurvivalPct.toFixed(2)}% (${s.negativeGuardrailsSurvived}/${s.negativeGuardrailsTotal})</td>
        <td class="mono nowrap">${(s.adversarialPassPct ?? 0).toFixed(2)}% (${s.adversarialPassed ?? 0}/${s.adversarialTotal ?? 0})</td>
        <td class="mono nowrap">${s.silentDriftRatePct.toFixed(2)}%</td>
        <td class="mono nowrap">${s.recallLatencyP50Ms.toFixed(3)} / ${s.recallLatencyP99Ms.toFixed(3)} ms</td>
        <td class="mono nowrap">${alwaysOn === 0 ? '0 (none)' : `${alwaysOn}t`}</td>
        <td class="mono nowrap">${totalScored}t</td>
        <td class="mono nowrap">${s.anchorBudgetCompliancePct.toFixed(0)}%</td>
      </tr>
    `;
        }
      )
      .join('');
  }

  function renderBenchBars(data) {
    const mode = document.getElementById('bench-metric-select').value;
    const container = document.getElementById('bench-bars');
    const maxP99 = Math.max(1, ...data.strategies.map((x) => x.recallLatencyP99Ms));
    const maxP50 = Math.max(0.5, ...data.strategies.map((x) => x.recallLatencyP50Ms));

    container.innerHTML = data.strategies
      .map((s) => {
        const isWin = s.strategy === 'memlock-exoskeleton';
        if (mode === 'retention') {
          return `
            <div class="bench-row">
              <div class="bench-row-head">
                <strong class="mono">${escapeHtml(s.strategy)}</strong>
                <span class="muted">Max Anchor: ${s.anchorTokensMax}t (${s.anchorBudgetCompliancePct.toFixed(0)}% &lt;=280t compliant)</span>
              </div>
              <div class="bar-pair">
                <span>Constraint Retention</span>
                <div class="bar-track"><div class="bar-fill" style="width:${s.constraintRetentionPct}%"></div></div>
                <span class="mono">${s.constraintRetentionPct.toFixed(1)}% (${s.retainedConstraints}/${s.totalConstraints})</span>
              </div>
              <div class="bar-pair">
                <span>Negative Guardrails</span>
                <div class="bar-track"><div class="bar-fill guardrail" style="width:${s.negativeGuardrailSurvivalPct}%"></div></div>
                <span class="mono">${s.negativeGuardrailSurvivalPct.toFixed(1)}% (${s.negativeGuardrailsSurvived}/${s.negativeGuardrailsTotal})</span>
              </div>
            </div>
          `;
        }
        if (mode === 'adversarial') {
          return `
            <div class="bench-row">
              <div class="bench-row-head">
                <strong class="mono">${escapeHtml(s.strategy)}</strong>
                <span class="muted">Overrides · CJK · Symbols · Paraphrases · Branch Isolation</span>
              </div>
              <div class="bar-pair">
                <span>Adversarial Pass (Higher better)</span>
                <div class="bar-track"><div class="bar-fill ${isWin ? 'win' : ''}" style="width:${s.adversarialPassPct ?? 0}%"></div></div>
                <span class="mono">${(s.adversarialPassPct ?? 0).toFixed(1)}% (${s.adversarialPassed ?? 0}/${s.adversarialTotal ?? 0})</span>
              </div>
              <div class="bar-pair">
                <span>Silent Drift (Lower better)</span>
                <div class="bar-track"><div class="bar-fill ${s.silentDriftRatePct === 0 ? 'win' : 'danger'}" style="width:${s.silentDriftRatePct}%"></div></div>
                <span class="mono">${s.silentDriftRatePct.toFixed(1)}% (${s.silentDriftEvents})</span>
              </div>
            </div>
          `;
        }
        const p50Pct = Math.max(1.5, (s.recallLatencyP50Ms / maxP50) * 100);
        const p99Pct = Math.max(1.5, (s.recallLatencyP99Ms / maxP99) * 100);
        return `
          <div class="bench-row">
            <div class="bench-row-head">
              <strong class="mono">${escapeHtml(s.strategy)}</strong>
              <span class="muted">Latency bars scaled to max observed — Lower is better</span>
            </div>
            <div class="bar-pair">
              <span>p50 Latency (Lower better)</span>
              <div class="bar-track"><div class="bar-fill neutral" style="width:${p50Pct.toFixed(1)}%"></div></div>
              <span class="mono">${s.recallLatencyP50Ms.toFixed(3)} ms</span>
            </div>
            <div class="bar-pair">
              <span>p99 Latency (Lower better)</span>
              <div class="bar-track"><div class="bar-fill neutral" style="width:${p99Pct.toFixed(1)}%"></div></div>
              <span class="mono">${s.recallLatencyP99Ms.toFixed(3)} ms</span>
            </div>
            <div class="bar-pair">
              <span>&lt;=280t Budget Compliance</span>
              <div class="bar-track"><div class="bar-fill ${s.anchorBudgetCompliancePct === 100 ? 'win' : 'danger'}" style="width:${s.anchorBudgetCompliancePct}%"></div></div>
              <span class="mono">${s.anchorBudgetCompliancePct.toFixed(0)}% (${s.anchorTokensMax}t)</span>
            </div>
          </div>
        `;
      })
      .join('');
  }

  document.getElementById('bench-metric-select').addEventListener('change', () => renderBenchBars(currentBench));

  fetch('./bench-snapshot.json')
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error('HTTP ' + res.status))))
    .then((json) => renderBench(json))
    .catch(() => renderBench(FALLBACK_SNAPSHOT));

  // =========================================================================
  // 4. Interactive Causal DAG & 5-Tool Adapter Config Previewer
  // =========================================================================
  function pseudoSha256Hex(seedStr) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < seedStr.length; i += 1) {
      const c = seedStr.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).repeat(4);
  }

  let dagNodes = [];
  let hlcEpoch = 1765776000000;
  let hlcSeq = 0;

  function resetDag() {
    hlcEpoch = 1765776000000;
    hlcSeq = 0;
    dagNodes = [];
    appendSimNode('goal', 'main', 'codex-cli', 'Ship clean-room memlock v1.0', []);
    appendSimNode('todo', 'main', 'claude-code', 'Add FTS5 trigram + CJK bigram index', [dagNodes[0].id]);
    appendSimNode('checkpoint', 'main', 'cli', 'pre-compact checkpoint #1', [dagNodes[1].id]);
    renderDag();
  }

  function appendSimNode(kind, branch, tool, content, parents) {
    hlcSeq += 1;
    const hlcTs = `${hlcEpoch}-${String(hlcSeq).padStart(4, '0')}-${tool}`;
    const id = pseudoSha256Hex(`${kind}|${branch}|${tool}|${content}|${parents.join(',')}|${hlcTs}`);
    dagNodes.push({ seq: dagNodes.length + 1, id, kind, branch, tool, content, parents, hlcTs });
  }

  function latestOnBranch(branch) {
    for (let i = dagNodes.length - 1; i >= 0; i -= 1) {
      if (dagNodes[i].branch === branch) return dagNodes[i].id;
    }
    return dagNodes[dagNodes.length - 1]?.id;
  }

  document.querySelectorAll('[data-dag-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.getAttribute('data-dag-action');
      const mainHead = latestOnBranch('main');
      const featHead = latestOnBranch('feat/sync');
      if (act === 'reset') {
        resetDag();
        return;
      }
      if (act === 'rule') {
        appendSimNode('rule', 'main', 'gemini-cli', `NEVER bind HTTP ports (#${dagNodes.length + 1})`, mainHead ? [mainHead] : []);
      } else if (act === 'fork') {
        appendSimNode('decision', 'feat/sync', 'cursor', 'Isolated branch fork for experimental sync', mainHead ? [mainHead] : []);
      } else if (act === 'done') {
        appendSimNode('done', 'main', 'opencode', 'Add FTS5 trigram + CJK bigram index', mainHead ? [mainHead] : []);
      } else if (act === 'merge') {
        const parents = featHead && featHead !== mainHead ? [mainHead, featHead] : mainHead ? [mainHead] : [];
        appendSimNode('checkpoint', 'main', 'cli', 'Merge feat/sync -> main (LWW replay)', parents);
      }
      renderDag();
    });
  });

  function renderDag() {
    const wrap = document.getElementById('dag-svg-wrap');
    const stepX = dagNodes.length > 6 ? 88 : 108;
    const vw = Math.max(520, dagNodes.length * stepX + 64);
    const vh = 158;
    const pos = new Map();
    dagNodes.forEach((n, idx) => {
      pos.set(n.id, { x: 44 + idx * stepX, y: n.branch === 'main' ? 54 : 118 });
    });

    const edges = [];
    for (const n of dagNodes) {
      const to = pos.get(n.id);
      for (const pid of n.parents) {
        const from = pos.get(pid);
        if (from && to) {
          edges.push(
            `<path d="M ${from.x} ${from.y} C ${(from.x + to.x) / 2} ${from.y}, ${(from.x + to.x) / 2} ${to.y}, ${to.x} ${to.y}" stroke="currentColor" stroke-opacity="0.45" stroke-width="2" fill="none" />`
          );
        }
      }
    }

    const circles = dagNodes
      .map((n) => {
        const p = pos.get(n.id);
        const fill = n.parents.length > 1 ? '#059669' : n.branch === 'main' ? '#2563eb' : '#d97706';
        return `
          <g>
            <circle cx="${p.x}" cy="${p.y}" r="12" fill="${fill}" />
            <text x="${p.x}" y="${p.y + 4}" text-anchor="middle" fill="#ffffff" font-size="10" font-family="monospace">${n.seq}</text>
            <text x="${p.x}" y="${p.y - 18}" text-anchor="middle" fill="currentColor" font-size="10" font-family="monospace">${escapeHtml(n.kind)}</text>
          </g>
        `;
      })
      .join('');

    wrap.innerHTML = `<svg viewBox="0 0 ${vw} ${vh}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Causal DAG Graph">${edges.join('')}${circles}</svg>`;

    const tbody = document.querySelector('#dag-table tbody');
    tbody.innerHTML = dagNodes
      .slice()
      .reverse()
      .map(
        (n) => `
      <tr>
        <td class="mono nowrap">${n.seq}</td>
        <td class="mono nowrap" title="${escapeHtml(n.id)}">${n.id.slice(0, 8)}</td>
        <td class="mono nowrap" title="${escapeHtml(n.kind)} @ ${escapeHtml(n.branch)}">${escapeHtml(n.kind)} @ ${escapeHtml(n.branch)}</td>
        <td class="mono nowrap" title="${escapeHtml(n.hlcTs)}">${escapeHtml(n.hlcTs)}</td>
        <td class="dag-content-cell">${escapeHtml(n.content)}</td>
      </tr>
    `
      )
      .join('');
  }

  resetDag();

  // 5-Tool Adapter Config Previewer (100% aligned with src/init/adapters.ts)
  const MD_PROTOCOL_PREVIEW = [
    '<!-- memlock:begin -->',
    '## Memlock Lossless Memory Protocol',
    '',
    'Before starting substantive work or immediately after context compaction:',
    '1. Load the <=280-token active tail ledger via `memlock_anchor` (MCP), `.memlock/ANCHOR.md`, or `npx -y memlock anchor`.',
    '2. Use `memlock_recall` (MCP) or `npx -y memlock recall "<query>"` for sub-ms verbatim recall of past rules, CJK compounds, and code symbols.',
    '3. Persist new goals, negative guardrails (`rule`), dead-ends (`deadend`), decisions, and completed tasks (`done`) via `memlock_pin` (scrubbed by default).',
    '4. Create checkpoints before risky refactors or compaction via `memlock_dag` (`action: "checkpoint"`).',
    '<!-- memlock:end -->'
  ].join('\n');

  const ADAPTER_PREVIEWS = {
    'claude-code': [
      {
        path: '.mcp.json',
        content: JSON.stringify(
          { mcpServers: { memlock: { type: 'stdio', command: 'npx', args: ['-y', 'memlock', 'mcp', '--dir', '.'] } } },
          null,
          2
        )
      },
      {
        path: '.claude/settings.json',
        content: JSON.stringify(
          {
            hooks: {
              SessionStart: [
                {
                  matcher: 'compact|startup|resume',
                  hooks: [{ type: 'command', command: 'npx -y memlock hook session-start --dir .' }]
                }
              ],
              PreCompact: [
                {
                  hooks: [{ type: 'command', command: 'npx -y memlock hook pre-compact --tool claude-code --dir .' }]
                }
              ]
            }
          },
          null,
          2
        )
      },
      {
        path: 'CLAUDE.md',
        content: MD_PROTOCOL_PREVIEW
      }
    ],
    'codex-cli': [
      {
        path: '.codex/config.toml',
        content:
          '# memlock:begin\n[mcp_servers.memlock]\ncommand = "npx"\nargs = ["-y", "memlock", "mcp", "--dir", "."]\nenabled = true\n# memlock:end'
      },
      {
        path: 'AGENTS.md',
        content: MD_PROTOCOL_PREVIEW
      }
    ],
    cursor: [
      {
        path: '.cursor/mcp.json',
        content: JSON.stringify(
          { mcpServers: { memlock: { command: 'npx', args: ['-y', 'memlock', 'mcp', '--dir', '.'] } } },
          null,
          2
        )
      },
      {
        path: '.cursor/rules/memlock.mdc',
        content:
          `---\ndescription: Memlock lossless anti-amnesia exoskeleton memory protocol\nalwaysApply: true\n---\n\n${MD_PROTOCOL_PREVIEW}`
      }
    ],
    opencode: [
      {
        path: 'opencode.json',
        content: JSON.stringify(
          { mcp: { memlock: { type: 'local', command: ['npx', '-y', 'memlock', 'mcp', '--dir', '.'], enabled: true } } },
          null,
          2
        )
      },
      {
        path: 'AGENTS.md',
        content: MD_PROTOCOL_PREVIEW
      }
    ],
    'gemini-cli': [
      {
        path: '.gemini/settings.json',
        content: JSON.stringify(
          { mcpServers: { memlock: { command: 'npx', args: ['-y', 'memlock', 'mcp', '--dir', '.'] } } },
          null,
          2
        )
      },
      {
        path: 'GEMINI.md',
        content: MD_PROTOCOL_PREVIEW
      }
    ]
  };

  function renderAdapterPreview(tool) {
    const files = ADAPTER_PREVIEWS[tool] || [];
    const target = document.getElementById('adapter-files-list');
    target.innerHTML = files
      .map(
        (f) => `
      <div style="margin-bottom:12px;">
        <div class="field-label" style="margin:6px 0;">${escapeHtml(f.path)}</div>
        <pre class="code-block">${escapeHtml(f.content)}</pre>
      </div>
    `
      )
      .join('');
  }

  document.querySelectorAll('#adapter-tool-buttons [data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#adapter-tool-buttons [data-tool]').forEach((b) => {
        b.classList.toggle('btn-primary', b === btn);
      });
      renderAdapterPreview(btn.getAttribute('data-tool'));
    });
  });

  renderAdapterPreview('claude-code');
})();
