/**
 * Deterministic Pre-Trade Risk Engine for Solana Perpetuals & Prediction-Market Event Divergence.
 * Zero external dependencies. 100% read-only, keyless, pure ESM.
 */

export const RISK_THRESHOLDS = Object.freeze({
  SAFE_MAX: 34,
  CAUTION_MAX: 64,
  EXTREME_FUNDING_APR_PCT: 25,
  HIGH_FUNDING_APR_PCT: 60,
  EXTREME_BASIS_PCT: 0.35,
  CRITICAL_BASIS_PCT: 1.0,
  THIN_OI_USD: 25_000,
  HIGH_OI_USD: 1_000_000,
  STALE_SNAPSHOT_MINUTES: 360,
});

/**
 * Normalize a numeric value safely.
 * @param {unknown} v
 * @param {number} fallback
 * @returns {number}
 */
export function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Convert an 8-hour or per-interval funding rate (percentage points from CoinGecko, e.g. 0.01 = 0.01%)
 * into annualized APR percentage. CoinGecko reports `funding_rate` as percentage per 8h interval
 * (3 intervals/day * 365 days = 1095 intervals/year).
 * @param {number} fundingRatePct
 * @param {number} intervalsPerDay
 * @returns {number}
 */
export function annualizeFundingPct(fundingRatePct, intervalsPerDay = 3) {
  const rate = toNum(fundingRatePct, 0);
  return Number((rate * intervalsPerDay * 365).toFixed(2));
}

/**
 * Compute mark-vs-index basis percentage: ((last - index) / index) * 100.
 * Falls back to exchange-reported `indexBasisPct` if index <= 0.
 * @param {number} lastPrice
 * @param {number} indexPrice
 * @param {number} fallbackBasisPct
 * @returns {number}
 */
export function computeBasisPct(lastPrice, indexPrice, fallbackBasisPct = 0) {
  const last = toNum(lastPrice, 0);
  const idx = toNum(indexPrice, 0);
  if (idx > 0 && last > 0) {
    return Number((((last - idx) / idx) * 100).toFixed(4));
  }
  return Number(toNum(fallbackBasisPct, 0).toFixed(4));
}

/**
 * Score a single Solana perpetual market for pre-trade leverage squeeze & basis risk (0..100).
 * Deterministic, transparent factor decomposition.
 * @param {object} market
 * @returns {object}
 */
export function scorePerpMarket(market) {
  const fundingRatePct = toNum(market.fundingRatePct ?? market.funding_rate, 0);
  const fundingAprPct =
    market.fundingAprPct !== undefined
      ? toNum(market.fundingAprPct, 0)
      : annualizeFundingPct(fundingRatePct);
  const basisPct =
    market.basisPct !== undefined
      ? toNum(market.basisPct, 0)
      : computeBasisPct(market.lastPrice, market.indexPrice, market.indexBasisPct);
  const openInterestUsd = Math.max(0, toNum(market.openInterestUsd, 0));
  const volume24hUsd = Math.max(0, toNum(market.volume24hUsd, 0));
  const spreadPct = Math.max(0, toNum(market.bidAskSpreadPct, 0));

  const absApr = Math.abs(fundingAprPct);
  const absBasis = Math.abs(basisPct);

  // 1. Funding Crowding Score (0..45)
  let fundingScore = 0;
  if (absApr >= 100) fundingScore = 45;
  else if (absApr >= RISK_THRESHOLDS.HIGH_FUNDING_APR_PCT) fundingScore = 36;
  else if (absApr >= RISK_THRESHOLDS.EXTREME_FUNDING_APR_PCT) fundingScore = 24;
  else if (absApr >= 12) fundingScore = 14;
  else fundingScore = Math.round((absApr / 12) * 10);

  // 2. Basis Dislocation Score (0..30)
  let basisScore = 0;
  if (absBasis >= 2.0) basisScore = 30;
  else if (absBasis >= RISK_THRESHOLDS.CRITICAL_BASIS_PCT) basisScore = 24;
  else if (absBasis >= RISK_THRESHOLDS.EXTREME_BASIS_PCT) basisScore = 16;
  else if (absBasis >= 0.15) basisScore = 8;
  else basisScore = Math.round((absBasis / 0.15) * 5);

  // 3. Liquidity & Spread Fragility Score (0..15)
  let liquidityScore = 0;
  if (openInterestUsd < 5_000) liquidityScore += 8;
  else if (openInterestUsd < RISK_THRESHOLDS.THIN_OI_USD) liquidityScore += 5;
  else if (openInterestUsd < 100_000) liquidityScore += 2;

  if (spreadPct >= 0.5) liquidityScore += 7;
  else if (spreadPct >= 0.15) liquidityScore += 4;
  else if (spreadPct >= 0.05) liquidityScore += 2;
  liquidityScore = Math.min(15, liquidityScore);

  // 4. Crowding-to-Volume Ratio (0..10): high OI relative to 24h turnover signals sticky crowded leverage
  let crowdingScore = 0;
  if (openInterestUsd > 0 && volume24hUsd > 0) {
    const oiToVol = openInterestUsd / volume24hUsd;
    if (oiToVol >= 3.0) crowdingScore = 10;
    else if (oiToVol >= 1.5) crowdingScore = 6;
    else if (oiToVol >= 0.75) crowdingScore = 3;
  } else if (openInterestUsd > 0 && volume24hUsd === 0) {
    crowdingScore = 8;
  }

  const riskScore = Math.min(100, Math.max(0, fundingScore + basisScore + liquidityScore + crowdingScore));
  const verdict =
    riskScore <= RISK_THRESHOLDS.SAFE_MAX
      ? 'SAFE'
      : riskScore <= RISK_THRESHOLDS.CAUTION_MAX
        ? 'CAUTION'
        : 'BLOCK';

  const crowdingSide =
    fundingAprPct > 5 ? 'LONG_CROWDED' : fundingAprPct < -5 ? 'SHORT_CROWDED' : 'BALANCED';

  const flags = [];
  if (absApr >= RISK_THRESHOLDS.HIGH_FUNDING_APR_PCT) flags.push('EXTREME_FUNDING_APR');
  else if (absApr >= RISK_THRESHOLDS.EXTREME_FUNDING_APR_PCT) flags.push('ELEVATED_FUNDING_APR');
  if (absBasis >= RISK_THRESHOLDS.CRITICAL_BASIS_PCT) flags.push('CRITICAL_BASIS_DISLOCATION');
  else if (absBasis >= RISK_THRESHOLDS.EXTREME_BASIS_PCT) flags.push('ELEVATED_BASIS_SPREAD');
  if (openInterestUsd < RISK_THRESHOLDS.THIN_OI_USD) flags.push('THIN_OPEN_INTEREST');
  if (spreadPct >= 0.25) flags.push('WIDE_BID_ASK_SPREAD');
  if (crowdingScore >= 6) flags.push('STICKY_OI_TURNOVER');

  return {
    riskScore,
    verdict,
    crowdingSide,
    fundingAprPct,
    basisPct,
    flags,
    breakdown: {
      fundingScore,
      basisScore,
      liquidityScore,
      crowdingScore,
    },
  };
}

/**
 * Validate a live snapshot before writing or serving. Fail-closed on corrupt/empty feeds.
 * @param {object} snapshot
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateSnapshot(snapshot) {
  const errors = [];
  if (!snapshot || typeof snapshot !== 'object') {
    return { ok: false, errors: ['Snapshot must be a non-null object'] };
  }
  if (!snapshot.generatedAt || Number.isNaN(Date.parse(snapshot.generatedAt))) {
    errors.push('Missing or invalid generatedAt ISO timestamp');
  }
  const slot = toNum(snapshot?.solanaL1?.slot, 0);
  if (slot <= 0) {
    errors.push('solanaL1.slot must be > 0');
  }
  if (!snapshot?.solanaL1?.jlpPool?.address) {
    errors.push('Missing solanaL1.jlpPool.address');
  }
  if (!Array.isArray(snapshot.markets) || snapshot.markets.length === 0) {
    errors.push('markets array must be non-empty');
  } else {
    const sample = snapshot.markets[0];
    if (!sample.symbol || !sample.exchangeId) {
      errors.push('Market entries must include symbol and exchangeId');
    }
  }
  if (!Array.isArray(snapshot.predictionMarkets)) {
    errors.push('predictionMarkets must be an array');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Audit a specific Solana perpetual market by symbol or base asset (case-insensitive).
 * @param {object} snapshot
 * @param {{ query: string, exchange?: string, side?: 'LONG'|'SHORT' }} params
 */
export function auditSolanaPerpMarket(snapshot, { query, exchange, side } = {}) {
  const q = String(query || '').trim().toUpperCase();
  if (!q) {
    return { ok: false, error: 'query is required (e.g. SOL, BTC, ETH, or SOL-PERP_USDC)' };
  }
  const exFilter = exchange ? String(exchange).trim().toLowerCase() : null;
  const markets = Array.isArray(snapshot?.markets) ? snapshot.markets : [];

  const matches = markets.filter((m) => {
    if (exFilter && m.exchangeId.toLowerCase() !== exFilter && !m.exchangeName.toLowerCase().includes(exFilter)) {
      return false;
    }
    const sym = String(m.symbol || '').toUpperCase();
    const base = String(m.base || '').toUpperCase();
    return sym === q || base === q || sym.includes(q);
  });

  if (matches.length === 0) {
    return {
      ok: false,
      error: `No live Solana perpetual market matched "${query}"`,
      availableSamples: markets.slice(0, 8).map((m) => `${m.base} (${m.exchangeId})`),
    };
  }

  // Sort by openInterestUsd desc so primary liquid contract comes first
  matches.sort((a, b) => toNum(b.openInterestUsd) - toNum(a.openInterestUsd));
  const primary = matches[0];
  const scored = scorePerpMarket(primary);

  let sideGuidance = 'Neutral pre-trade check.';
  const normSide = side ? String(side).toUpperCase() : null;
  if (normSide === 'LONG') {
    if (scored.crowdingSide === 'LONG_CROWDED' && scored.riskScore >= 35) {
      sideGuidance = `CAUTION/BLOCK for LONG: longs pay ${scored.fundingAprPct}% APR with ${scored.basisPct}% basis; elevated long-squeeze risk.`;
    } else if (scored.crowdingSide === 'SHORT_CROWDED') {
      sideGuidance = `Constructive carry for LONG: shorts currently pay ${Math.abs(scored.fundingAprPct)}% APR.`;
    } else {
      sideGuidance = 'Balanced funding for LONG entry.';
    }
  } else if (normSide === 'SHORT') {
    if (scored.crowdingSide === 'SHORT_CROWDED' && scored.riskScore >= 35) {
      sideGuidance = `CAUTION/BLOCK for SHORT: shorts pay ${Math.abs(scored.fundingAprPct)}% APR; elevated short-squeeze risk.`;
    } else if (scored.crowdingSide === 'LONG_CROWDED') {
      sideGuidance = `Constructive carry for SHORT: longs currently pay ${scored.fundingAprPct}% APR.`;
    } else {
      sideGuidance = 'Balanced funding for SHORT entry.';
    }
  }

  return {
    ok: true,
    generatedAt: snapshot.generatedAt,
    solanaSlot: snapshot.solanaL1?.slot ?? null,
    matchCount: matches.length,
    primary: {
      symbol: primary.symbol,
      base: primary.base,
      target: primary.target,
      exchangeId: primary.exchangeId,
      exchangeName: primary.exchangeName,
      lastPrice: primary.lastPrice,
      indexPrice: primary.indexPrice,
      openInterestUsd: primary.openInterestUsd,
      volume24hUsd: primary.volume24hUsd,
      fundingRatePct: primary.fundingRatePct,
      ...scored,
      sideGuidance,
    },
    alternatives: matches.slice(1, 5).map((m) => ({
      symbol: m.symbol,
      exchangeId: m.exchangeId,
      openInterestUsd: m.openInterestUsd,
      fundingAprPct: m.fundingAprPct,
      basisPct: m.basisPct,
      riskScore: m.riskScore,
      verdict: m.verdict,
    })),
  };
}

/**
 * List top Solana perpetual markets exhibiting extreme funding APR or basis dislocation.
 * @param {object} snapshot
 * @param {{ limit?: number, minRiskScore?: number, minOiUsd?: number, exchange?: string }} opts
 */
export function listExtremeFundingAlerts(snapshot, opts = {}) {
  const limit = Math.min(50, Math.max(1, toNum(opts.limit, 10)));
  const minRiskScore = Math.max(0, toNum(opts.minRiskScore, 20));
  const minOiUsd = Math.max(0, toNum(opts.minOiUsd, 0));
  const exFilter = opts.exchange ? String(opts.exchange).trim().toLowerCase() : null;

  const markets = Array.isArray(snapshot?.markets) ? snapshot.markets : [];
  const filtered = markets
    .filter((m) => {
      if (exFilter && m.exchangeId.toLowerCase() !== exFilter) return false;
      if (toNum(m.openInterestUsd) < minOiUsd) return false;
      return toNum(m.riskScore) >= minRiskScore;
    })
    .sort((a, b) => {
      if (toNum(b.riskScore) !== toNum(a.riskScore)) return toNum(b.riskScore) - toNum(a.riskScore);
      return Math.abs(toNum(b.fundingAprPct)) - Math.abs(toNum(a.fundingAprPct));
    });

  return {
    ok: true,
    generatedAt: snapshot?.generatedAt ?? null,
    solanaSlot: snapshot?.solanaL1?.slot ?? null,
    totalEvaluated: markets.length,
    alertCount: filtered.length,
    alerts: filtered.slice(0, limit).map((m) => ({
      symbol: m.symbol,
      base: m.base,
      exchangeId: m.exchangeId,
      exchangeName: m.exchangeName,
      fundingAprPct: m.fundingAprPct,
      basisPct: m.basisPct,
      openInterestUsd: m.openInterestUsd,
      riskScore: m.riskScore,
      verdict: m.verdict,
      crowdingSide: m.crowdingSide,
      flags: m.flags,
    })),
  };
}

/**
 * Compare a Solana perp market's funding/basis posture against live prediction-market implied probabilities
 * to detect Perp-vs-Prediction Event-Risk Divergence.
 * @param {object} snapshot
 * @param {{ asset?: string, keyword?: string }} opts
 */
export function comparePredictionHedge(snapshot, opts = {}) {
  const asset = String(opts.asset || 'BTC').trim().toUpperCase();
  const keyword = opts.keyword ? String(opts.keyword).trim().toLowerCase() : '';
  const perpAudit = auditSolanaPerpMarket(snapshot, { query: asset });
  const pmList = Array.isArray(snapshot?.predictionMarkets) ? snapshot.predictionMarkets : [];

  const assetRegex =
    asset === 'BTC'
      ? /bitcoin|btc|fed|rate|recession|satoshi/i
      : asset === 'SOL'
        ? /solana|sol\b|crypto|fed|rate|bitcoin/i
        : asset === 'ETH'
          ? /ethereum|eth\b|crypto|fed|rate|bitcoin/i
          : new RegExp(`${asset}|crypto|fed|rate|bitcoin`, 'i');

  const relevantPm = pmList
    .filter((pm) => {
      const hay = `${pm.question || ''} ${pm.category || ''} ${pm.slug || ''}`;
      if (keyword && !hay.toLowerCase().includes(keyword)) return false;
      return keyword ? true : assetRegex.test(hay);
    })
    .slice(0, 6);

  const selectedPm = relevantPm.length > 0 ? relevantPm : pmList.slice(0, 4);

  // Detect event-risk divergence: high-probability macro/downside event (>45% YES) paired with crowded perp funding
  const highImpactEvents = selectedPm.filter((pm) => {
    const p = toNum(pm.yesProbabilityPct, 0);
    return p >= 35 && p <= 98;
  });

  const perpPrimary = perpAudit.ok ? perpAudit.primary : null;
  let divergenceLevel = 'LOW';
  let hedgeNote = 'No acute cross-market event divergence detected between Solana perp funding and prediction markets.';

  if (perpPrimary && highImpactEvents.length > 0) {
    const absApr = Math.abs(toNum(perpPrimary.fundingAprPct, 0));
    const hasMacroShock = highImpactEvents.some((e) => /dip|crash|increase|hike|recession|tariff/i.test(e.question));
    if (perpPrimary.verdict === 'BLOCK' || (absApr >= 25 && hasMacroShock)) {
      divergenceLevel = 'HIGH';
      hedgeNote = `HIGH EVENT-RISK DIVERGENCE: ${perpPrimary.symbol} shows ${perpPrimary.fundingAprPct}% funding APR (${perpPrimary.verdict}) while ${highImpactEvents.length} active prediction market(s) price material macro/downside tail risk. Consider sizing down or hedging via event contracts.`;
    } else if (perpPrimary.verdict === 'CAUTION' || hasMacroShock) {
      divergenceLevel = 'MODERATE';
      hedgeNote = `MODERATE DIVERGENCE: ${perpPrimary.symbol} (${perpPrimary.verdict}, ${perpPrimary.fundingAprPct}% APR) overlaps with active macro/crypto event pricing. Monitor basis before adding leverage.`;
    }
  }

  return {
    ok: true,
    generatedAt: snapshot?.generatedAt ?? null,
    asset,
    divergenceLevel,
    hedgeNote,
    perpContext: perpPrimary
      ? {
          symbol: perpPrimary.symbol,
          exchangeId: perpPrimary.exchangeId,
          fundingAprPct: perpPrimary.fundingAprPct,
          basisPct: perpPrimary.basisPct,
          riskScore: perpPrimary.riskScore,
          verdict: perpPrimary.verdict,
          crowdingSide: perpPrimary.crowdingSide,
        }
      : null,
    predictionMarkets: selectedPm.map((pm) => ({
      question: pm.question,
      yesProbabilityPct: pm.yesProbabilityPct,
      noProbabilityPct: pm.noProbabilityPct,
      volume24hUsd: pm.volume24hUsd,
      liquidityUsd: pm.liquidityUsd,
      source: pm.source,
      url: pm.url,
    })),
  };
}

/**
 * Return Solana L1 RPC slot, JLP Pool health, program liveness, and snapshot freshness age.
 * @param {object} snapshot
 * @param {number} nowMs
 */
export function getSolanaPerpsSnapshotHealth(snapshot, nowMs = Date.now()) {
  const validation = validateSnapshot(snapshot);
  const generatedMs = snapshot?.generatedAt ? Date.parse(snapshot.generatedAt) : NaN;
  const ageMinutes = Number.isFinite(generatedMs)
    ? Math.max(0, Number(((nowMs - generatedMs) / 60_000).toFixed(1)))
    : null;
  const isFresh = ageMinutes !== null && ageMinutes <= RISK_THRESHOLDS.STALE_SNAPSHOT_MINUTES;

  return {
    ok: validation.ok,
    validationErrors: validation.errors,
    generatedAt: snapshot?.generatedAt ?? null,
    ageMinutes,
    freshnessStatus: !validation.ok ? 'INVALID' : isFresh ? 'FRESH' : 'STALE',
    solanaL1: {
      rpcEndpoint: snapshot?.solanaL1?.rpcEndpoint ?? null,
      slot: snapshot?.solanaL1?.slot ?? null,
      epoch: snapshot?.solanaL1?.epoch ?? null,
      jlpPoolAumUsd: snapshot?.solanaL1?.jlpPool?.aumUsd ?? null,
      jlpCustodyCount: snapshot?.solanaL1?.jlpPool?.custodies?.length ?? 0,
      programsHealthy: Array.isArray(snapshot?.solanaL1?.programs)
        ? snapshot.solanaL1.programs.every((p) => p.executable === true)
        : false,
    },
    counts: {
      markets: snapshot?.markets?.length ?? 0,
      exchanges: snapshot?.exchanges?.length ?? 0,
      predictionMarkets: snapshot?.predictionMarkets?.length ?? 0,
      blockVerdicts: (snapshot?.markets || []).filter((m) => m.verdict === 'BLOCK').length,
      cautionVerdicts: (snapshot?.markets || []).filter((m) => m.verdict === 'CAUTION').length,
    },
  };
}
