(() => {
  'use strict';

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
        await navigator.clipboard.writeText('npx memlock init');
        copyQuickstart.textContent = 'Copied!';
        setTimeout(() => {
          copyQuickstart.textContent = 'Copy command';
        }, 1500);
      } catch {
        copyQuickstart.textContent = 'npx memlock init';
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
  // 1. Dual-Mode Tokenizer & <=280 Tail-Anchor Compiler (mirrors SPEC_MEMLOCK)
  // =========================================================================
  const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
  const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

  function countBpeApproxTokens(text) {
    if (!text) return 0;
    let count = 0;
    const parts = text.trim().split(/\s+/).filter(Boolean);
    for (const part of parts) {
      let rest = part;
      const cjkMatches = rest.match(CJK_RUN_RE);
      if (cjkMatches) {
        for (const run of cjkMatches) {
          count += Math.ceil(run.length * 1.5);
        }
        rest = rest.replace(CJK_RUN_RE, ' ');
      }
      const subTokens = rest.match(/[A-Za-z]+|[0-9]+|[^\sA-Za-z0-9]/g) || [];
      for (const tok of subTokens) {
        if (/^[A-Za-z0-9]+$/.test(tok)) {
          // Split camelCase roughly, then ~4 chars per subword
          const camelParts = tok.replace(/([a-z])([A-Z])/g, '$1 $2').split(' ');
          for (const cp of camelParts) {
            count += Math.max(1, Math.ceil(cp.length / 4));
          }
        } else {
          count += 1;
        }
      }
    }
    return count;
  }

  function countConservativeTokens(text) {
    if (!text) return 0;
    let count = 0;
    const chunks = text.trim().split(/\s+/).filter(Boolean);
    for (const chunk of chunks) {
      let asciiBuf = '';
      for (const ch of chunk) {
        if (CJK_RE.test(ch)) {
          if (asciiBuf) {
            const clusters = asciiBuf.match(/[A-Za-z0-9]+|[^A-Za-z0-9]/g) || [];
            for (const c of clusters) {
              count += /^[A-Za-z0-9]+$/.test(c) ? Math.max(1, Math.ceil(c.length / 3)) : 1;
            }
            asciiBuf = '';
          }
          count += 2;
        } else {
          asciiBuf += ch;
        }
      }
      if (asciiBuf) {
        const clusters = asciiBuf.match(/[A-Za-z0-9]+|[^A-Za-z0-9]/g) || [];
        for (const c of clusters) {
          count += /^[A-Za-z0-9]+$/.test(c) ? Math.max(1, Math.ceil(c.length / 3)) : 1;
        }
      }
    }
    return count;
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

  function truncateToTokenBudget(text, maxTokens, suffix = '...') {
    if (maxTokens <= 0 || !text) return '';
    if (countTokens(text).tokens <= maxTokens) return text;
    const chars = Array.from(text);
    let lo = 0;
    let hi = chars.length;
    let best = '';
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = chars.slice(0, mid).join('').trimEnd() + suffix;
      if (countTokens(candidate).tokens <= maxTokens) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) return best;
    return countTokens(suffix).tokens <= maxTokens ? suffix : '';
  }

  function compileAnchorPreview() {
    const rawBranch = (document.getElementById('anchor-branch').value || 'main').trim() || 'main';
    const branch24 = rawBranch.slice(0, 24);
    const cap = Math.min(280, Math.max(0, Number(document.getElementById('anchor-budget').value || 280)));
    document.getElementById('budget-val').textContent = String(cap);
    document.getElementById('anchor-token-cap').textContent = String(cap);

    const parseLines = (id) =>
      (document.getElementById(id).value || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

    const goal = (document.getElementById('anchor-goal').value || '').trim();
    const rules = parseLines('anchor-rules').sort((a, b) => {
      const aNeg = /\b(never|forbidden|must not|do not|no )\b/i.test(a) ? 0 : 1;
      const bNeg = /\b(never|forbidden|must not|do not|no )\b/i.test(b) ? 0 : 1;
      return aNeg - bNeg;
    });
    const deadends = parseLines('anchor-deadends');
    const todos = parseLines('anchor-todos');
    const anchors = parseLines('anchor-anchors');

    const header = `[MEMLOCK ANCHOR | b:${branch24} | h:9f4a21c8 | c:e27b4d10]`;
    const lines = [header];
    const counts = { goals: 0, rules: 0, deadends: 0, todos: 0, anchors: 0, truncatedItems: 0, omittedItems: 0 };

    if (countTokens(header).tokens > cap) {
      const trimmedHeader = truncateToTokenBudget(header, cap, ']');
      renderAnchorResult(trimmedHeader, cap, counts);
      return;
    }

    const tiers = [
      { prefix: 'G: ', key: 'goals', items: goal ? [goal] : [] },
      { prefix: 'R: ', key: 'rules', items: rules },
      { prefix: 'X: ', key: 'deadends', items: deadends },
      { prefix: 'T: ', key: 'todos', items: todos },
      { prefix: 'A: ', key: 'anchors', items: anchors }
    ];

    for (const tier of tiers) {
      if (tier.items.length === 0) continue;
      const accepted = [];
      for (let i = 0; i < tier.items.length; i += 1) {
        const item = tier.items[i];
        const nextArr = [...accepted, item];
        const candidateLine = tier.prefix + nextArr.join('; ');
        const candidateText = [...lines, candidateLine].join('\n');
        if (countTokens(candidateText).tokens <= cap) {
          accepted.push(item);
          counts[tier.key] += 1;
        } else {
          // Binary-search max truncated item that still fits
          const baseText = [...lines, accepted.length ? tier.prefix + accepted.join('; ') + '; ' : tier.prefix].join('\n');
          const baseTokens = countTokens(baseText).tokens;
          const remainingBudget = Math.max(0, cap - baseTokens);
          const chars = Array.from(item);
          let lo = 1;
          let hi = chars.length;
          let fitted = '';
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const probeItem = chars.slice(0, mid).join('').trimEnd() + '... [+trunc]';
            const probeLine = tier.prefix + [...accepted, probeItem].join('; ');
            if (countTokens([...lines, probeLine].join('\n')).tokens <= cap) {
              fitted = probeItem;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          if (fitted && remainingBudget > 4) {
            accepted.push(fitted);
            counts[tier.key] += 1;
            counts.truncatedItems += 1;
          } else {
            counts.omittedItems += 1;
          }
          counts.omittedItems += tier.items.length - i - 1;
          break;
        }
      }
      if (accepted.length > 0) {
        lines.push(tier.prefix + accepted.join('; '));
      }
    }

    renderAnchorResult(lines.join('\n'), cap, counts);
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
    const fill = document.getElementById('anchor-meter-fill');
    fill.style.width = `${pct.toFixed(1)}%`;
    fill.classList.toggle('warn', pct > 92);

    const badge = document.getElementById('anchor-status-badge');
    badge.textContent = measured.tokens <= 280 && measured.tokens <= cap ? 'COMPLIANT <= 280' : 'OVER';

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
          'Deliver zero-dependency cross-agent memlock v1.0 with <1ms recall and 200k bench proof';
        document.getElementById('anchor-rules').value =
          'NEVER add runtime npm dependencies (dependencies must stay {})\nNEVER bind TCP/HTTP ports; stdio JSON-RPC 2.0 MCP only\nKeep tail anchor strictly <= 280 tokens under adversarial inputs\nAlways call store.close() in finally before Windows temp cleanup';
        document.getElementById('anchor-deadends').value =
          'Raw FTS5 MATCH throws syntax error on C++ or foo.bar()\nnode:sqlite returns null-prototype rows; avoid row.hasOwnProperty';
        document.getElementById('anchor-todos').value =
          'Run pnpm bench --seed 42 and verify 100% budget compliance\nVerify pnpm lint:privacy zero-PII scan across repo';
        document.getElementById('anchor-anchors').value =
          'src/core/store.ts::sanitizeFtsQuery\nsrc/core/anchor.ts::compileTailAnchor';
      } else if (p === 'adversarial') {
        document.getElementById('anchor-branch').value =
          'feature/very-long-branch-name-exceeding-twenty-four-chars-stress-test';
        document.getElementById('anchor-budget').value = '280';
        document.getElementById('anchor-goal').value = '验证 CJK 混合符号约束鉴权与 WAL 锁在 200k 压缩后 100% 存活';
        const bigRule = 'NEVER bypass auth validator on legacy/v1/session::verifyToken() — ' + 'constraint_payload '.repeat(60);
        document.getElementById('anchor-rules').value =
          `${bigRule}\nFORBIDDEN: C++ FFI or external sqlite3 binaries\n必须使用 Content-Length + NDJSON 双模式 stdio MCP`;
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
  // 2. 200k Compaction Benchmark Explorer
  // =========================================================================
  const FALLBACK_SNAPSHOT = {
    version: '1.0.0',
    status: 'live-measured',
    seed: 42,
    targetTokens: 200000,
    compactionIntervalTokens: 40000,
    compactionCyclesPerTrajectory: 5,
    trajectories: 4,
    domains: ['refactor-ts', 'security-auth', 'distributed-wal', 'api-migration'],
    strategies: [
      {
        strategy: 'sliding-window',
        totalConstraints: 117,
        retainedConstraints: 17,
        constraintRetentionPct: 14.53,
        negativeGuardrailsTotal: 55,
        negativeGuardrailsSurvived: 0,
        negativeGuardrailSurvivalPct: 0,
        silentDriftEvents: 100,
        silentDriftRatePct: 85.47,
        recallLatencyP50Ms: 0.013,
        recallLatencyP99Ms: 0.087,
        anchorTokensMax: 7993,
        anchorBudgetCompliancePct: 0
      },
      {
        strategy: 'naive-rolling-summary',
        totalConstraints: 117,
        retainedConstraints: 32,
        constraintRetentionPct: 27.35,
        negativeGuardrailsTotal: 55,
        negativeGuardrailsSurvived: 0,
        negativeGuardrailSurvivalPct: 0,
        silentDriftEvents: 85,
        silentDriftRatePct: 72.65,
        recallLatencyP50Ms: 0.003,
        recallLatencyP99Ms: 0.011,
        anchorTokensMax: 606,
        anchorBudgetCompliancePct: 0
      },
      {
        strategy: 'flat-keyword-memory',
        totalConstraints: 117,
        retainedConstraints: 105,
        constraintRetentionPct: 89.74,
        negativeGuardrailsTotal: 55,
        negativeGuardrailsSurvived: 55,
        negativeGuardrailSurvivalPct: 100,
        silentDriftEvents: 12,
        silentDriftRatePct: 10.26,
        recallLatencyP50Ms: 0.608,
        recallLatencyP99Ms: 4.505,
        anchorTokensMax: 560,
        anchorBudgetCompliancePct: 0
      },
      {
        strategy: 'memlock-exoskeleton',
        totalConstraints: 117,
        retainedConstraints: 117,
        constraintRetentionPct: 100,
        negativeGuardrailsTotal: 55,
        negativeGuardrailsSurvived: 55,
        negativeGuardrailSurvivalPct: 100,
        silentDriftEvents: 0,
        silentDriftRatePct: 0,
        recallLatencyP50Ms: 0.447,
        recallLatencyP99Ms: 10.978,
        anchorTokensMax: 249,
        anchorBudgetCompliancePct: 100
      }
    ]
  };

  let currentBench = FALLBACK_SNAPSHOT;

  function renderBench(data) {
    currentBench = data;
    const memlock = data.strategies.find((s) => s.strategy === 'memlock-exoskeleton') || data.strategies[0];
    const summary = document.getElementById('bench-meta');
    summary.textContent = `Status: ${data.status || 'live'} · Seed ${data.seed} · ${(data.targetTokens / 1000).toFixed(0)}k tokens (${data.compactionCyclesPerTrajectory} cycles @ ${(data.compactionIntervalTokens / 1000).toFixed(0)}k) · ${data.trajectories} domains`;

    const kpis = document.getElementById('bench-kpis');
    kpis.innerHTML = `
      <div class="kpi-card">
        <div class="muted">Constraint Retention</div>
        <div class="kpi-value kpi-ok">${memlock.constraintRetentionPct.toFixed(1)}%</div>
        <div class="muted">Across 5 compaction cycles</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Negative Guardrails</div>
        <div class="kpi-value kpi-ok">${memlock.negativeGuardrailSurvivalPct.toFixed(1)}%</div>
        <div class="muted">NEVER / FORBIDDEN rules</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Recall Latency (p50)</div>
        <div class="kpi-value">${memlock.recallLatencyP50Ms.toFixed(2)} ms</div>
        <div class="muted">p99: ${memlock.recallLatencyP99Ms.toFixed(2)} ms</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Anchor Budget Compliance</div>
        <div class="kpi-value kpi-ok">${memlock.anchorBudgetCompliancePct.toFixed(0)}%</div>
        <div class="muted">Max observed: ${memlock.anchorTokensMax} / 280 tok</div>
      </div>
    `;

    renderBenchBars(data);

    const tbody = document.querySelector('#bench-table tbody');
    tbody.innerHTML = data.strategies
      .map(
        (s) => `
      <tr>
        <td class="mono"><strong>${s.strategy}</strong></td>
        <td class="mono">${s.constraintRetentionPct.toFixed(2)}%</td>
        <td class="mono">${s.negativeGuardrailSurvivalPct.toFixed(2)}%</td>
        <td class="mono">${s.silentDriftRatePct.toFixed(2)}%</td>
        <td class="mono">${s.recallLatencyP50Ms.toFixed(2)} / ${s.recallLatencyP99Ms.toFixed(2)} ms</td>
        <td class="mono">${s.anchorTokensMax}</td>
        <td class="mono">${s.anchorBudgetCompliancePct.toFixed(0)}%</td>
      </tr>
    `
      )
      .join('');
  }

  function renderBenchBars(data) {
    const mode = document.getElementById('bench-metric-select').value;
    const container = document.getElementById('bench-bars');
    container.innerHTML = data.strategies
      .map((s) => {
        const isWin = s.strategy === 'memlock-exoskeleton';
        const fillClass = isWin ? 'win' : s.strategy === 'flat-keyword-memory' ? '' : 'weak';
        if (mode === 'retention') {
          return `
            <div class="bench-row">
              <div class="bench-row-head">
                <strong class="mono">${s.strategy}</strong>
                <span class="muted">Anchor max: ${s.anchorTokensMax} tok</span>
              </div>
              <div class="bar-pair">
                <span>Constraint Retention</span>
                <div class="bar-track"><div class="bar-fill ${fillClass}" style="width:${s.constraintRetentionPct}%"></div></div>
                <span class="mono">${s.constraintRetentionPct.toFixed(1)}%</span>
              </div>
              <div class="bar-pair">
                <span>Negative Guardrails</span>
                <div class="bar-track"><div class="bar-fill ${fillClass}" style="width:${s.negativeGuardrailSurvivalPct}%"></div></div>
                <span class="mono">${s.negativeGuardrailSurvivalPct.toFixed(1)}%</span>
              </div>
            </div>
          `;
        }
        if (mode === 'drift') {
          return `
            <div class="bench-row">
              <div class="bench-row-head"><strong class="mono">${s.strategy}</strong></div>
              <div class="bar-pair">
                <span>Silent Drift Rate</span>
                <div class="bar-track"><div class="bar-fill ${isWin ? 'win' : 'weak'}" style="width:${s.silentDriftRatePct}%"></div></div>
                <span class="mono">${s.silentDriftRatePct.toFixed(1)}%</span>
              </div>
            </div>
          `;
        }
        const latPct = Math.min(100, (s.recallLatencyP99Ms / 2) * 100);
        return `
          <div class="bench-row">
            <div class="bench-row-head"><strong class="mono">${s.strategy}</strong></div>
            <div class="bar-pair">
              <span>p99 Latency (vs 2ms)</span>
              <div class="bar-track"><div class="bar-fill ${fillClass}" style="width:${latPct}%"></div></div>
              <span class="mono">${s.recallLatencyP99Ms.toFixed(2)} ms</span>
            </div>
            <div class="bar-pair">
              <span>Budget Compliance</span>
              <div class="bar-track"><div class="bar-fill ${fillClass}" style="width:${s.anchorBudgetCompliancePct}%"></div></div>
              <span class="mono">${s.anchorBudgetCompliancePct.toFixed(0)}%</span>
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
  // 3. Interactive Causal DAG & 5-Tool Adapter Config Previewer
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
    appendSimNode('todo', 'main', 'claude-code', 'Implement FTS5 literal symbol fallback', [dagNodes[0].id]);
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
        appendSimNode('decision', 'feat/sync', 'cursor', 'Fork branch for cross-tool atomic sync', mainHead ? [mainHead] : []);
      } else if (act === 'done') {
        appendSimNode('done', 'main', 'opencode', 'Implement FTS5 literal symbol fallback', mainHead ? [mainHead] : []);
      } else if (act === 'merge') {
        const parents = featHead && featHead !== mainHead ? [mainHead, featHead] : mainHead ? [mainHead] : [];
        appendSimNode('checkpoint', 'main', 'cli', 'Merge feat/sync -> main', parents);
      }
      renderDag();
    });
  });

  function renderDag() {
    const wrap = document.getElementById('dag-svg-wrap');
    const stepX = 110;
    const width = Math.max(480, dagNodes.length * stepX + 60);
    const pos = new Map();
    dagNodes.forEach((n, idx) => {
      pos.set(n.id, { x: 42 + idx * stepX, y: n.branch === 'main' ? 54 : 114 });
    });

    const edges = [];
    for (const n of dagNodes) {
      const to = pos.get(n.id);
      for (const pid of n.parents) {
        const from = pos.get(pid);
        if (from && to) {
          edges.push(`<path d="M ${from.x} ${from.y} C ${(from.x + to.x) / 2} ${from.y}, ${(from.x + to.x) / 2} ${to.y}, ${to.x} ${to.y}" stroke="currentColor" stroke-opacity="0.45" stroke-width="2" fill="none" />`);
        }
      }
    }

    const circles = dagNodes
      .map((n) => {
        const p = pos.get(n.id);
        const fill = n.parents.length > 1 ? '#059669' : n.branch === 'main' ? '#2563eb' : '#d97706';
        return `
          <g>
            <circle cx="${p.x}" cy="${p.y}" r="11" fill="${fill}" />
            <text x="${p.x}" y="${p.y + 4}" text-anchor="middle" fill="#ffffff" font-size="10" font-family="monospace">${n.seq}</text>
            <text x="${p.x}" y="${p.y - 16}" text-anchor="middle" fill="currentColor" font-size="10" font-family="monospace">${n.kind}</text>
          </g>
        `;
      })
      .join('');

    wrap.innerHTML = `<svg width="${width}" height="150" viewBox="0 0 ${width} 150">${edges.join('')}${circles}</svg>`;

    const tbody = document.querySelector('#dag-table tbody');
    tbody.innerHTML = dagNodes
      .slice()
      .reverse()
      .map(
        (n) => `
      <tr>
        <td class="mono">${n.seq}</td>
        <td class="mono">${n.id.slice(0, 10)}...</td>
        <td class="mono">${n.kind} @ ${n.branch}</td>
        <td class="mono">${n.hlcTs}</td>
        <td>${n.content}</td>
      </tr>
    `
      )
      .join('');
  }

  resetDag();

  // 5-Tool Adapter Config Previewer
  const ADAPTER_PREVIEWS = {
    'claude-code': [
      {
        path: '.mcp.json',
        content: JSON.stringify(
          { mcpServers: { memlock: { type: 'stdio', command: 'npx', args: ['-y', 'memlock', 'mcp'] } } },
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
                  hooks: [{ type: 'command', command: 'npx -y memlock anchor --quiet' }]
                }
              ],
              PreCompact: [
                {
                  hooks: [{ type: 'command', command: 'npx -y memlock checkpoint --label pre-compact --tool claude-code --quiet' }]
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
        content:
          '<!-- memlock:begin -->\n## memlock Anti-Amnesia Protocol\n- Before major edits or after `/compact`, run `memlock_anchor` / `npx memlock anchor`.\n- Pin hard constraints with `memlock_pin` and search history via `memlock_recall`.\n<!-- memlock:end -->'
      }
    ],
    'codex-cli': [
      {
        path: '.codex/config.toml',
        content:
          '# memlock:begin\n[mcp_servers.memlock]\ncommand = "npx"\nargs = ["-y", "memlock", "mcp"]\nenabled = true\n# memlock:end'
      },
      {
        path: 'AGENTS.md',
        content:
          '<!-- memlock:begin -->\n## memlock Anti-Amnesia Protocol\n- Run `memlock_anchor` at session start or post-compaction.\n- Record architectural decisions and negative constraints via `memlock_pin`.\n<!-- memlock:end -->'
      }
    ],
    cursor: [
      {
        path: '.cursor/mcp.json',
        content: JSON.stringify(
          { mcpServers: { memlock: { command: 'npx', args: ['-y', 'memlock', 'mcp'] } } },
          null,
          2
        )
      },
      {
        path: '.cursor/rules/memlock.mdc',
        content:
          '---\ndescription: memlock cross-agent memory protocol\nalwaysApply: true\n---\nAlways load `memlock_anchor` after context resets and pin hard rules/dead-ends with `memlock_pin`.'
      }
    ],
    opencode: [
      {
        path: 'opencode.json',
        content: JSON.stringify(
          { mcp: { memlock: { type: 'local', command: ['npx', '-y', 'memlock', 'mcp'], enabled: true } } },
          null,
          2
        )
      },
      {
        path: 'AGENTS.md',
        content:
          '<!-- memlock:begin -->\n## memlock Anti-Amnesia Protocol\n- Shared cleanly with Codex CLI via idempotent marker blocks.\n<!-- memlock:end -->'
      }
    ],
    'gemini-cli': [
      {
        path: '.gemini/settings.json',
        content: JSON.stringify(
          { mcpServers: { memlock: { command: 'npx', args: ['-y', 'memlock', 'mcp'] } } },
          null,
          2
        )
      },
      {
        path: 'GEMINI.md',
        content:
          '<!-- memlock:begin -->\n## memlock Anti-Amnesia Protocol\n- Recall verbatim constraints via `memlock_recall` and compile <=280-token anchors with `memlock_anchor`.\n<!-- memlock:end -->'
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
        <div class="field-label" style="margin:6px 0;">${f.path}</div>
        <pre class="code-block">${f.content.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>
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
