/**
 * Interactive Terminal Frontend for Solana Perps Funding Guard.
 * Zero external CDN dependencies, zero console errors, URL-shareable state.
 */

const state = {
  snapshot: null,
  filtered: [],
  asset: 'BTC',
};

const $ = (id) => document.getElementById(id);

function fmtUsd(n) {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (Math.abs(v) >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

function fmtPrice(n) {
  const v = Number(n || 0);
  if (v === 0) return '—';
  if (v >= 1000) return `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  if (v >= 1) return `$${v.toFixed(3)}`;
  return `$${v.toPrecision(4)}`;
}

function fmtSignedPct(n, digits = 2) {
  const v = Number(n || 0);
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 2400);
}

function readUrlFilters() {
  const p = new URLSearchParams(window.location.search);
  if (p.get('q')) $('filter-search').value = p.get('q');
  if (p.get('ex')) $('filter-exchange').value = p.get('ex');
  if (p.get('verdict')) $('filter-verdict').value = p.get('verdict');
  if (p.get('minOi')) $('filter-min-oi').value = p.get('minOi');
  if (p.get('sort')) $('filter-sort').value = p.get('sort');
}

function buildShareUrl() {
  const u = new URL(window.location.href);
  u.search = '';
  const q = $('filter-search').value.trim();
  const ex = $('filter-exchange').value;
  const verdict = $('filter-verdict').value;
  const minOi = $('filter-min-oi').value;
  const sort = $('filter-sort').value;
  if (q) u.searchParams.set('q', q);
  if (ex !== 'ALL') u.searchParams.set('ex', ex);
  if (verdict !== 'ALL') u.searchParams.set('verdict', verdict);
  if (minOi !== '0') u.searchParams.set('minOi', minOi);
  if (sort !== 'riskScore') u.searchParams.set('sort', sort);
  return u.toString();
}

function renderTopStatus(snap) {
  const slot = snap.solanaL1?.slot ?? 0;
  const epoch = snap.solanaL1?.epoch ?? '—';
  $('badge-slot').textContent = `Mainnet Slot: ${Number(slot).toLocaleString('en-US')}`;
  $('l1-epoch-tag').textContent = `Epoch ${epoch}`;

  const ageMin = Math.max(0, Math.round((Date.now() - Date.parse(snap.generatedAt)) / 60_000));
  const freshEl = $('badge-freshness');
  const label = ageMin < 60 ? `${ageMin}m ago` : `${(ageMin / 60).toFixed(1)}h ago`;
  freshEl.textContent = `Snapshot: ${label}`;
  freshEl.className = `badge ${ageMin <= 360 ? 'badge-live' : 'badge-warn'}`;

  $('kpi-jlp-aum').textContent = fmtUsd(snap.solanaL1?.jlpPool?.aumUsd);
  $('kpi-jlp-sub').textContent = `${snap.solanaL1?.jlpPool?.custodyCount ?? 0} verified L1 custodies`;
  $('kpi-total-oi').textContent = fmtUsd(snap.summary?.totalOpenInterestUsd);
  $('kpi-total-vol').textContent = `24h Vol: ${fmtUsd(snap.summary?.totalVolume24hUsd)}`;
  $('kpi-markets').textContent = `${snap.summary?.totalMarkets ?? 0} / ${snap.summary?.totalExchanges ?? 0}`;
  $('kpi-exchanges').textContent = (snap.exchanges || []).map((e) => e.name).join(' · ');
  $('kpi-alerts').textContent = `${(snap.summary?.blockCount ?? 0) + (snap.summary?.cautionCount ?? 0)}`;
  $('kpi-verdicts').textContent = `${snap.summary?.blockCount ?? 0} BLOCK · ${snap.summary?.cautionCount ?? 0} CAUTION · ${snap.summary?.safeCount ?? 0} SAFE`;
  $('kpi-pm-count').textContent = `${snap.predictionMarkets?.length ?? 0}`;
  $('footer-ts').textContent = `Snapshot UTC: ${snap.generatedAt}`;
}

function renderFundingChart(markets) {
  const top = [...markets]
    .sort((a, b) => Math.abs(b.fundingAprPct) - Math.abs(a.fundingAprPct))
    .slice(0, 12);

  const width = 620;
  const rowH = 26;
  const padTop = 18;
  const padBottom = 18;
  const labelW = 148;
  const valueW = 76;
  const chartW = width - labelW - valueW - 16;
  const height = padTop + top.length * rowH + padBottom;
  const maxAbs = Math.max(10, ...top.map((m) => Math.abs(m.fundingAprPct)));
  const zeroX = labelW + chartW / 2;

  const rows = top
    .map((m, i) => {
      const y = padTop + i * rowH;
      const val = m.fundingAprPct;
      const barLen = Math.max(2, (Math.abs(val) / maxAbs) * (chartW / 2 - 6));
      const x = val >= 0 ? zeroX : zeroX - barLen;
      const fill = val >= 0 ? '#14f195' : '#f43f5e';
      const shortSym = m.symbol.length > 18 ? `${m.symbol.slice(0, 17)}…` : m.symbol;
      return `
        <g>
          <text x="${labelW - 8}" y="${y + 15}" text-anchor="end" fill="#cbd5e1" font-size="11" font-family="ui-monospace, monospace">${esc(shortSym)}</text>
          <rect x="${x.toFixed(1)}" y="${y + 4}" width="${barLen.toFixed(1)}" height="15" rx="3" fill="${fill}" opacity="0.88">
            <title>${esc(m.symbol)} (${esc(m.exchangeName)}): ${fmtSignedPct(val)} APR</title>
          </rect>
          <text x="${width - 6}" y="${y + 15}" text-anchor="end" fill="${fill}" font-size="11" font-family="ui-monospace, monospace">${fmtSignedPct(val)}</text>
        </g>`;
    })
    .join('');

  $('chart-funding').innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Top 12 Extreme Annualized Funding APR">
      <line x1="${zeroX}" y1="${padTop - 4}" x2="${zeroX}" y2="${height - padBottom}" stroke="#334155" stroke-dasharray="3 3" />
      <text x="${zeroX}" y="12" text-anchor="middle" fill="#8b9bb8" font-size="10" font-family="ui-monospace, monospace">0% APR</text>
      ${rows}
    </svg>`;
}

function renderBasisChart(markets) {
  const top = [...markets]
    .sort((a, b) => Math.abs(b.basisPct) - Math.abs(a.basisPct))
    .slice(0, 10);

  const width = 620;
  const rowH = 30;
  const padTop = 18;
  const padBottom = 16;
  const labelW = 152;
  const valueW = 92;
  const barMaxW = width - labelW - valueW - 14;
  const height = padTop + top.length * rowH + padBottom;
  const maxLog = Math.max(1, ...top.map((m) => Math.log10(1 + Math.abs(m.basisPct))));

  const rows = top
    .map((m, i) => {
      const y = padTop + i * rowH;
      const absB = Math.abs(m.basisPct);
      const barW = Math.max(4, (Math.log10(1 + absB) / maxLog) * barMaxW);
      const fill = m.verdict === 'BLOCK' ? '#f43f5e' : m.verdict === 'CAUTION' ? '#f59e0b' : '#38bdf8';
      const shortSym = m.symbol.length > 18 ? `${m.symbol.slice(0, 17)}…` : m.symbol;
      return `
        <g>
          <text x="${labelW - 8}" y="${y + 16}" text-anchor="end" fill="#cbd5e1" font-size="11" font-family="ui-monospace, monospace">${esc(shortSym)}</text>
          <rect x="${labelW}" y="${y + 5}" width="${barW.toFixed(1)}" height="16" rx="3" fill="${fill}" opacity="0.86">
            <title>${esc(m.symbol)}: Basis ${fmtSignedPct(m.basisPct)} | Risk ${m.riskScore} (${m.verdict})</title>
          </rect>
          <text x="${width - 6}" y="${y + 16}" text-anchor="end" fill="${fill}" font-size="11" font-family="ui-monospace, monospace">${fmtSignedPct(m.basisPct)} · ${m.riskScore}</text>
        </g>`;
    })
    .join('');

  $('chart-basis').innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Top 10 Mark vs Index Basis Dislocations">
      <text x="${labelW}" y="12" fill="#8b9bb8" font-size="10" font-family="ui-monospace, monospace">Log-scaled |Basis %| (exact value + risk score at right)</text>
      ${rows}
    </svg>`;
}

function showAuditDrawer(m) {
  const drawer = $('audit-drawer');
  drawer.classList.remove('hidden');
  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
      <div>
        <strong>${esc(m.symbol)}</strong> · <span style="color:var(--muted)">${esc(m.exchangeName)}</span>
        <span class="verdict verdict-${esc(m.verdict)}" style="margin-left:8px;">${esc(m.verdict)} (${m.riskScore}/100)</span>
      </div>
      <button id="btn-close-drawer" class="btn" type="button">Close</button>
    </div>
    <div class="audit-grid">
      <div class="audit-box">Funding Score: <strong>${m.breakdown?.fundingScore ?? 0}/45</strong><br/>APR: ${fmtSignedPct(m.fundingAprPct)}</div>
      <div class="audit-box">Basis Score: <strong>${m.breakdown?.basisScore ?? 0}/30</strong><br/>Basis: ${fmtSignedPct(m.basisPct, 3)}</div>
      <div class="audit-box">Liquidity Score: <strong>${m.breakdown?.liquidityScore ?? 0}/15</strong><br/>OI: ${fmtUsd(m.openInterestUsd)}</div>
      <div class="audit-box">Crowding Score: <strong>${m.breakdown?.crowdingScore ?? 0}/10</strong><br/>Side: ${esc(m.crowdingSide)}</div>
    </div>
    <pre class="code-block" style="margin-top:10px;">node bin/perps-guard.mjs audit ${esc(m.base || m.symbol)} --exchange ${esc(m.exchangeId)} --side LONG</pre>
  `;
  $('btn-close-drawer').addEventListener('click', () => drawer.classList.add('hidden'));
}

function applyFilters() {
  const snap = state.snapshot;
  if (!snap) return;
  const q = $('filter-search').value.trim().toUpperCase();
  const ex = $('filter-exchange').value;
  const verdict = $('filter-verdict').value;
  const minOi = Number($('filter-min-oi').value || 0);
  const sortKey = $('filter-sort').value;

  const rows = snap.markets.filter((m) => {
    if (ex !== 'ALL' && m.exchangeId !== ex) return false;
    if (verdict !== 'ALL' && m.verdict !== verdict) return false;
    if (m.openInterestUsd < minOi) return false;
    if (q && !m.symbol.toUpperCase().includes(q) && !m.base.toUpperCase().includes(q)) return false;
    return true;
  });

  rows.sort((a, b) => {
    if (sortKey === 'absFunding') return Math.abs(b.fundingAprPct) - Math.abs(a.fundingAprPct);
    if (sortKey === 'absBasis') return Math.abs(b.basisPct) - Math.abs(a.basisPct);
    if (sortKey === 'openInterestUsd') return b.openInterestUsd - a.openInterestUsd;
    if (sortKey === 'volume24hUsd') return b.volume24hUsd - a.volume24hUsd;
    return b.riskScore - a.riskScore || Math.abs(b.fundingAprPct) - Math.abs(a.fundingAprPct);
  });

  state.filtered = rows;
  $('filter-count').textContent = `${rows.length} of ${snap.markets.length} markets`;

  const tbody = $('markets-tbody');
  tbody.innerHTML = rows
    .slice(0, 120)
    .map(
      (m, idx) => `
      <tr data-idx="${idx}">
        <td><strong>${esc(m.symbol)}</strong></td>
        <td>${esc(m.exchangeName)}</td>
        <td class="num">${fmtPrice(m.lastPrice)} / ${fmtPrice(m.indexPrice)}</td>
        <td class="num ${m.fundingAprPct >= 0 ? 'pos' : 'neg'}">${fmtSignedPct(m.fundingAprPct)}</td>
        <td class="num ${Math.abs(m.basisPct) >= 0.35 ? 'neg' : ''}">${fmtSignedPct(m.basisPct, 3)}</td>
        <td class="num">${fmtUsd(m.openInterestUsd)}</td>
        <td class="num">${fmtUsd(m.volume24hUsd)}</td>
        <td class="num"><strong>${m.riskScore}</strong></td>
        <td><span class="verdict verdict-${esc(m.verdict)}">${esc(m.verdict)}</span></td>
        <td>${(m.flags || []).slice(0, 2).map((f) => `<span class="flag-tag">${esc(f)}</span>`).join('') || `<span class="flag-tag">${esc(m.crowdingSide)}</span>`}</td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('tr').forEach((tr) => {
    tr.addEventListener('click', () => {
      const m = state.filtered[Number(tr.dataset.idx)];
      if (m) showAuditDrawer(m);
    });
  });
}

function renderPredictionDivergence(asset) {
  state.asset = asset;
  const snap = state.snapshot;
  if (!snap) return;

  const perp = snap.markets
    .filter((m) => m.base === asset || m.symbol.toUpperCase().startsWith(asset))
    .sort((a, b) => b.openInterestUsd - a.openInterestUsd)[0];

  const regex =
    asset === 'BTC'
      ? /bitcoin|btc|fed|rate|satoshi/i
      : asset === 'SOL'
        ? /solana|sol\b|crypto|fed|rate|bitcoin/i
        : /ethereum|eth\b|crypto|fed|rate|bitcoin/i;

  const pmMatches = (snap.predictionMarkets || []).filter((p) => regex.test(`${p.question} ${p.slug}`));
  const list = (pmMatches.length ? pmMatches : snap.predictionMarkets || []).slice(0, 5);
  const hasMacroShock = list.some((p) => p.yesProbabilityPct >= 35 && /dip|crash|increase|hike|recession/i.test(p.question));

  let level = 'LOW';
  if (perp && (perp.verdict === 'BLOCK' || (Math.abs(perp.fundingAprPct) >= 25 && hasMacroShock))) level = 'HIGH';
  else if (perp && (perp.verdict === 'CAUTION' || hasMacroShock)) level = 'MODERATE';

  $('kpi-pm-div').textContent = `${asset} Divergence: ${level}`;
  const banner = $('divergence-banner');
  banner.className = `divergence-banner div-${level}`;
  banner.innerHTML = perp
    ? `<strong>${level} EVENT-RISK DIVERGENCE (${esc(asset)})</strong>: Primary perp <code>${esc(perp.symbol)}</code> on ${esc(perp.exchangeName)} sits at <strong>${fmtSignedPct(perp.fundingAprPct)} APR</strong> (Basis ${fmtSignedPct(perp.basisPct, 3)}, Verdict <strong>${esc(perp.verdict)}</strong>) alongside ${list.length} active prediction market(s).`
    : `<strong>${level}</strong>: Displaying active crypto/macro prediction markets.`;

  $('pm-list').innerHTML = list
    .map(
      (pm) => `
      <div class="pm-item">
        <div class="pm-q"><a href="${esc(pm.url)}" target="_blank" rel="noopener">${esc(pm.question)}</a></div>
        <div class="pm-meta">
          <span>YES ${pm.yesProbabilityPct}% · NO ${pm.noProbabilityPct}%</span>
          <span>24h Vol ${fmtUsd(pm.volume24hUsd)} · Liq ${fmtUsd(pm.liquidityUsd)}</span>
        </div>
        <div class="pm-bar"><div class="pm-bar-yes" style="width:${Math.min(100, Math.max(0, pm.yesProbabilityPct))}%"></div></div>
      </div>`
    )
    .join('');
}

function renderSolanaL1(snap) {
  const l1 = snap.solanaL1 || {};
  $('l1-programs').innerHTML = (l1.programs || [])
    .map(
      (p) => `
      <div class="prog-card">
        <div class="prog-title">
          <span>${esc(p.name)}</span>
          <span class="verdict ${p.executable ? 'verdict-SAFE' : 'verdict-BLOCK'}">${p.executable ? 'EXECUTABLE' : 'INACTIVE'}</span>
        </div>
        <div>ID: ${esc(p.programId.slice(0, 12))}…${esc(p.programId.slice(-8))}</div>
        <div style="color:var(--muted)">Lamports: ${Number(p.lamports || 0).toLocaleString('en-US')}${p.stateAccount ? ` · State PDA ${p.stateAccount.dataBytes}B` : ''}</div>
      </div>`
    )
    .join('');

  $('custodies-tbody').innerHTML = (l1.jlpPool?.custodies || [])
    .map(
      (c) => `
      <tr>
        <td><strong>${esc(c.symbol)}</strong></td>
        <td style="font-family:var(--font-mono)">${esc(c.address.slice(0, 8))}…${esc(c.address.slice(-6))}</td>
        <td>${c.isStable ? 'Stable' : 'Volatile'}</td>
        <td class="num">${c.vaultTokenBalance !== null ? Number(c.vaultTokenBalance).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—'}</td>
        <td><span class="verdict ${c.poolVerified ? 'verdict-SAFE' : 'verdict-CAUTION'}">${c.poolVerified ? 'OK' : 'WARN'}</span></td>
      </tr>`
    )
    .join('');

  $('l1-decode-note').textContent = `Decoded L1 fields: ${(l1.jlpPool?.decodedFields || []).join(', ')}. ${l1.jlpPool?.unparsedFieldsNote || ''}`;
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function bindEvents() {
  for (const id of ['filter-search', 'filter-exchange', 'filter-verdict', 'filter-min-oi', 'filter-sort']) {
    $(id).addEventListener('input', applyFilters);
    $(id).addEventListener('change', applyFilters);
  }

  document.querySelectorAll('.pill[data-asset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.pill[data-asset]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderPredictionDivergence(btn.dataset.asset);
    });
  });

  $('btn-export-csv').addEventListener('click', () => {
    const header = 'symbol,exchange,lastPrice,indexPrice,fundingAprPct,basisPct,openInterestUsd,volume24hUsd,riskScore,verdict';
    const lines = state.filtered.map((m) =>
      [m.symbol, m.exchangeId, m.lastPrice, m.indexPrice, m.fundingAprPct, m.basisPct, m.openInterestUsd, m.volume24hUsd, m.riskScore, m.verdict]
        .map((v) => `"${String(v ?? '').replaceAll('"', '""')}"`)
        .join(',')
    );
    downloadFile('solana-perps-funding-guard.csv', [header, ...lines].join('\n'), 'text/csv;charset=utf-8');
    showToast(`Exported ${state.filtered.length} rows to CSV`);
  });

  $('btn-export-json').addEventListener('click', () => {
    downloadFile('solana-perps-funding-guard.json', JSON.stringify(state.filtered, null, 2), 'application/json');
    showToast(`Exported ${state.filtered.length} rows to JSON`);
  });

  $('btn-share-url').addEventListener('click', async () => {
    const url = buildShareUrl();
    window.history.replaceState({}, '', url);
    try {
      await navigator.clipboard.writeText(url);
      showToast('Shareable filter URL copied');
    } catch {
      showToast('Filter URL updated in address bar');
    }
  });

  $('btn-copy-mcp').addEventListener('click', async () => {
    const txt = $('mcp-config-code').textContent;
    try {
      await navigator.clipboard.writeText(txt);
      showToast('MCP config copied');
    } catch {
      showToast('Select and copy the MCP JSON block');
    }
  });
}

async function init() {
  bindEvents();
  const res = await fetch('./data/snapshot.json', { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to load snapshot.json: HTTP ${res.status}`);
  const snap = await res.json();
  state.snapshot = snap;

  // Populate exchange selector
  const exSel = $('filter-exchange');
  for (const ex of snap.exchanges || []) {
    const opt = document.createElement('option');
    opt.value = ex.id;
    opt.textContent = `${ex.name} (${ex.perpetualPairsCount})`;
    exSel.appendChild(opt);
  }

  readUrlFilters();
  renderTopStatus(snap);
  renderFundingChart(snap.markets || []);
  renderBasisChart(snap.markets || []);
  renderSolanaL1(snap);
  renderPredictionDivergence('BTC');
  applyFilters();
}

init().catch((err) => {
  const el = $('divergence-banner');
  if (el) el.textContent = `Load error: ${err.message}`;
});
