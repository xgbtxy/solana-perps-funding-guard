#!/usr/bin/env node
/**
 * Live Zero-Dependency Data Collector for Solana Perps Funding Guard.
 * Sources (100% keyless, read-only, public):
 *   1. Solana Mainnet-Beta L1 RPC (getSlot, getEpochInfo, getLatestBlockhash, getMultipleAccounts)
 *      - Jupiter Perps Program, JLP Pool, 6 Custody accounts & SPL Vault balances
 *      - Drift V2 Program & State PDA liveness
 *   2. CoinGecko Public Derivatives API (Solana perp DEX venues: Pacifica, GMX Perpetuals V2 Solana)
 *   3. Polymarket Gamma Public API (Active crypto & macro prediction markets)
 *
 * Fail-closed: validates snapshot before atomic write; never overwrites on corrupt/empty data.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  annualizeFundingPct,
  computeBasisPct,
  scorePerpMarket,
  toNum,
  validateSnapshot,
  comparePredictionHedge,
} from '../lib/guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'docs', 'data');
const SNAPSHOT_PATH = path.join(DATA_DIR, 'snapshot.json');
const BRIEF_PATH = path.join(DATA_DIR, 'daily-brief.md');

const SOLANA_RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const JUPITER_PERPS_PROGRAM = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
const JUPITER_JLP_POOL = '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq';
const DRIFT_PROGRAM = 'dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH';
const DRIFT_STATE_PDA = '5zpq7DvB6UdFFvpmBPspGPNfUGoBRRCE2HHg5u3gxcsN';

const KNOWN_MINTS = Object.freeze({
  So11111111111111111111111111111111111111112: 'SOL',
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs': 'ETH (Wormhole)',
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh': 'WBTC (Wormhole)',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
  JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD: 'JupUSD',
});

const COINGECKO_SOLANA_VENUES = [
  { id: 'pacifica', fallbackName: 'Pacifica (Solana)', chain: 'Solana' },
  { id: 'gmx-perpetuals-v2-solana', fallbackName: 'GMX Perpetuals V2 (Solana)', chain: 'Solana' },
];

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function encodeBase58(bytes) {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) + BigInt(b);
  let out = '';
  while (num > 0n) {
    out = B58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out || '1';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithRetry(url, init = {}, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      const res = await fetch(url, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          'user-agent': 'solana-perps-funding-guard/1.0 (+https://github.com/xgbtxy/solana-perps-funding-guard)',
          ...(init.headers || {}),
        },
      });
      clearTimeout(timer);
      if (res.status === 429 && attempt < retries) {
        await sleep(2500 * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(1500 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function rpcCall(method, params = []) {
  const body = await fetchJsonWithRetry(SOLANA_RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (body.error) {
    throw new Error(`Solana RPC ${method} error: ${JSON.stringify(body.error)}`);
  }
  return body.result;
}

async function collectSolanaL1() {
  const [slot, epochInfo, blockhashRes, coreAccounts] = await Promise.all([
    rpcCall('getSlot', [{ commitment: 'confirmed' }]),
    rpcCall('getEpochInfo', [{ commitment: 'confirmed' }]),
    rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }]),
    rpcCall('getMultipleAccounts', [
      [JUPITER_PERPS_PROGRAM, JUPITER_JLP_POOL, DRIFT_PROGRAM, DRIFT_STATE_PDA],
      { encoding: 'base64', commitment: 'confirmed' },
    ]),
  ]);

  const [jupProgAcc, jlpPoolAcc, driftProgAcc, driftStateAcc] = coreAccounts.value;
  if (!jlpPoolAcc || !jlpPoolAcc.data?.[0]) {
    throw new Error('Failed to fetch Jupiter JLP Pool account on Solana Mainnet');
  }

  // Decode JLP Pool Anchor layout:
  // [0..8] discriminator, [8..12] name len, [12..12+nameLen] UTF-8 name,
  // [vecOffset..vecOffset+4] custodies count, [..count*32] custody pubkeys, [after..+16] aum_usd (u128, 1e6 scale)
  const poolBuf = Buffer.from(jlpPoolAcc.data[0], 'base64');
  const nameLen = poolBuf.readUInt32LE(8);
  const poolName = poolBuf.subarray(12, 12 + nameLen).toString('utf8');
  const vecOffset = 12 + nameLen;
  const custodyCount = poolBuf.readUInt32LE(vecOffset);
  const custodyAddresses = [];
  for (let i = 0; i < custodyCount && i < 16; i++) {
    const start = vecOffset + 4 + i * 32;
    custodyAddresses.push(encodeBase58(poolBuf.subarray(start, start + 32)));
  }
  const afterCustodies = vecOffset + 4 + custodyCount * 32;
  const aumLo = poolBuf.readBigUInt64LE(afterCustodies);
  const aumHi = poolBuf.readBigUInt64LE(afterCustodies + 8);
  const aumUsdRaw = aumLo + (aumHi << 64n);
  const aumUsd = Number((Number(aumUsdRaw) / 1e6).toFixed(2));

  // Fetch all JLP Custody accounts and decode verified header fields
  const custodyAccountsRes = await rpcCall('getMultipleAccounts', [
    custodyAddresses,
    { encoding: 'base64', commitment: 'confirmed' },
  ]);

  const parsedCustodies = [];
  const tokenAccountAddresses = [];

  for (let i = 0; i < custodyAddresses.length; i++) {
    const acc = custodyAccountsRes.value[i];
    if (!acc || !acc.data?.[0]) continue;
    const buf = Buffer.from(acc.data[0], 'base64');
    const poolPubkey = encodeBase58(buf.subarray(8, 40));
    const mint = encodeBase58(buf.subarray(40, 72));
    const tokenAccount = encodeBase58(buf.subarray(72, 104));
    const decimals = buf.readUInt8(104);
    const isStable = buf.readUInt8(105) === 1;
    tokenAccountAddresses.push(tokenAccount);
    parsedCustodies.push({
      address: custodyAddresses[i],
      symbol: KNOWN_MINTS[mint] || `${mint.slice(0, 4)}..${mint.slice(-4)}`,
      mint,
      tokenAccount,
      decimals,
      isStable,
      poolVerified: poolPubkey === JUPITER_JLP_POOL,
      accountBytes: buf.length,
      lamports: acc.lamports,
      vaultTokenBalance: null,
    });
  }

  // Fetch SPL Token vault balances (standard SPL Token Account layout: u64 amount at offset 64)
  if (tokenAccountAddresses.length > 0) {
    const vaultRes = await rpcCall('getMultipleAccounts', [
      tokenAccountAddresses,
      { encoding: 'base64', commitment: 'confirmed' },
    ]);
    for (let i = 0; i < parsedCustodies.length; i++) {
      const vAcc = vaultRes.value[i];
      if (!vAcc || !vAcc.data?.[0]) continue;
      const vBuf = Buffer.from(vAcc.data[0], 'base64');
      if (vBuf.length >= 72) {
        const rawAmount = vBuf.readBigUInt64LE(64);
        const uiAmount = Number(rawAmount) / 10 ** parsedCustodies[i].decimals;
        parsedCustodies[i].vaultTokenBalance = Number(uiAmount.toFixed(4));
      }
    }
  }

  return {
    rpcEndpoint: SOLANA_RPC,
    slot,
    epoch: epochInfo.epoch,
    slotIndex: epochInfo.slotIndex,
    slotsInEpoch: epochInfo.slotsInEpoch,
    latestBlockhash: blockhashRes?.value?.blockhash ?? null,
    programs: [
      {
        name: 'Jupiter Perps',
        programId: JUPITER_PERPS_PROGRAM,
        executable: Boolean(jupProgAcc?.executable),
        lamports: jupProgAcc?.lamports ?? 0,
        owner: jupProgAcc?.owner ?? null,
      },
      {
        name: 'Drift Protocol V2',
        programId: DRIFT_PROGRAM,
        executable: Boolean(driftProgAcc?.executable),
        lamports: driftProgAcc?.lamports ?? 0,
        owner: driftProgAcc?.owner ?? null,
        stateAccount: {
          address: DRIFT_STATE_PDA,
          dataBytes: driftStateAcc?.data?.[0] ? Buffer.from(driftStateAcc.data[0], 'base64').length : 0,
          ownerVerified: driftStateAcc?.owner === DRIFT_PROGRAM,
        },
      },
    ],
    jlpPool: {
      address: JUPITER_JLP_POOL,
      name: poolName,
      dataBytes: poolBuf.length,
      aumUsd,
      custodyCount: parsedCustodies.length,
      decodedFields: ['name', 'custodies', 'aumUsd', 'custody.mint', 'custody.decimals', 'custody.isStable', 'splVault.amount'],
      unparsedFieldsNote: 'Internal fee/borrowing rate curves are intentionally left undecoded to avoid speculative off-IDL offsets.',
      custodies: parsedCustodies,
    },
  };
}

async function collectCoinGeckoSolanaPerps() {
  const exchanges = [];
  const markets = [];

  for (let idx = 0; idx < COINGECKO_SOLANA_VENUES.length; idx++) {
    const venue = COINGECKO_SOLANA_VENUES[idx];
    if (idx > 0) await sleep(1800);
    const url = `https://api.coingecko.com/api/v3/derivatives/exchanges/${venue.id}?include_tickers=all`;
    const data = await fetchJsonWithRetry(url);
    const tickers = Array.isArray(data.tickers) ? data.tickers : [];

    exchanges.push({
      id: venue.id,
      name: data.name || venue.fallbackName,
      chain: venue.chain,
      openInterestBtc: toNum(data.open_interest_btc, 0),
      tradeVolume24hBtc: toNum(data.trade_volume_24h_btc, 0),
      perpetualPairsCount: tickers.length,
      url: data.url || null,
    });

    for (const t of tickers) {
      if (t.contract_type && t.contract_type !== 'perpetual') continue;
      const fundingRatePct = toNum(t.funding_rate, 0);
      const fundingAprPct = annualizeFundingPct(fundingRatePct, 3);
      const lastPrice = toNum(t.last, 0);
      const indexPrice = toNum(t.index, 0);
      const basisPct = computeBasisPct(lastPrice, indexPrice, t.index_basis_percentage);
      const openInterestUsd = Number(toNum(t.open_interest_usd, 0).toFixed(2));
      const volume24hUsd = Number(toNum(t.converted_volume?.usd, 0).toFixed(2));
      const bidAskSpreadPct = Number((toNum(t.bid_ask_spread, 0) * 100).toFixed(4));

      const entry = {
        symbol: String(t.symbol || `${t.base}-${t.target}`),
        base: String(t.base || '').toUpperCase(),
        target: String(t.target || 'USD').toUpperCase(),
        exchangeId: venue.id,
        exchangeName: data.name || venue.fallbackName,
        lastPrice,
        indexPrice,
        fundingRatePct: Number(fundingRatePct.toFixed(6)),
        fundingAprPct,
        basisPct,
        bidAskSpreadPct,
        openInterestUsd,
        volume24hUsd,
        h24ChangePct: Number(toNum(t.h24_percentage_change, 0).toFixed(2)),
        tradeUrl: t.trade_url || data.url || null,
      };
      const scored = scorePerpMarket(entry);
      markets.push({
        ...entry,
        riskScore: scored.riskScore,
        verdict: scored.verdict,
        crowdingSide: scored.crowdingSide,
        flags: scored.flags,
        breakdown: scored.breakdown,
      });
    }
  }

  markets.sort((a, b) => b.openInterestUsd - a.openInterestUsd);
  return { exchanges, markets };
}

async function collectPolymarketEvents() {
  const url =
    'https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=60&order=volume24hr&ascending=false';
  const raw = await fetchJsonWithRetry(url);
  if (!Array.isArray(raw)) return [];

  const relevant = raw.filter((m) =>
    /bitcoin|btc|solana|sol\b|ethereum|eth\b|crypto|fed\b|interest rate|recession|tariff|inflation|s&p|nasdaq|gold|oil/i.test(
      `${m.question || ''} ${m.slug || ''}`
    )
  );

  return relevant.slice(0, 12).map((m) => {
    let yesProb = 0;
    let noProb = 0;
    try {
      const arr = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : m.outcomePrices;
      if (Array.isArray(arr) && arr.length >= 2) {
        yesProb = Number((toNum(arr[0], 0) * 100).toFixed(2));
        noProb = Number((toNum(arr[1], 0) * 100).toFixed(2));
      }
    } catch {
      // keep 0 if unparseable
    }
    return {
      id: String(m.id || m.slug || ''),
      question: String(m.question || ''),
      slug: String(m.slug || ''),
      yesProbabilityPct: yesProb,
      noProbabilityPct: noProb,
      volume24hUsd: Math.round(toNum(m.volume24hr, 0)),
      liquidityUsd: Math.round(toNum(m.liquidityNum ?? m.liquidity, 0)),
      endDate: m.endDate || null,
      source: 'Polymarket Gamma API',
      url: m.slug ? `https://polymarket.com/market/${m.slug}` : 'https://polymarket.com',
    };
  });
}

function buildDailyBrief(snapshot) {
  const totalOi = snapshot.markets.reduce((s, m) => s + m.openInterestUsd, 0);
  const totalVol = snapshot.markets.reduce((s, m) => s + m.volume24hUsd, 0);
  const blockCount = snapshot.markets.filter((m) => m.verdict === 'BLOCK').length;
  const cautionCount = snapshot.markets.filter((m) => m.verdict === 'CAUTION').length;
  const topAlerts = [...snapshot.markets]
    .sort((a, b) => b.riskScore - a.riskScore || Math.abs(b.fundingAprPct) - Math.abs(a.fundingAprPct))
    .slice(0, 8);
  const hedge = comparePredictionHedge(snapshot, { asset: 'BTC' });

  const lines = [
    `# Solana Perps Funding & Event-Risk Daily Brief`,
    ``,
    `- **Generated (UTC)**: \`${snapshot.generatedAt}\``,
    `- **Solana Mainnet Slot**: \`${snapshot.solanaL1.slot}\` (Epoch \`${snapshot.solanaL1.epoch}\`)`,
    `- **Jupiter JLP Pool On-Chain AUM**: \`$${snapshot.solanaL1.jlpPool.aumUsd.toLocaleString('en-US')}\` (${snapshot.solanaL1.jlpPool.custodyCount} verified custodies)`,
    `- **Tracked Solana Perp Markets**: \`${snapshot.markets.length}\` across \`${snapshot.exchanges.length}\` live venues (Total OI: \`$${Math.round(totalOi).toLocaleString('en-US')}\`, 24h Vol: \`$${Math.round(totalVol).toLocaleString('en-US')}\`)`,
    `- **Pre-Trade Risk Distribution**: \`${blockCount}\` BLOCK · \`${cautionCount}\` CAUTION · \`${snapshot.markets.length - blockCount - cautionCount}\` SAFE`,
    `- **Cross-Market Event Divergence (BTC)**: \`${hedge.divergenceLevel}\` — ${hedge.hedgeNote}`,
    ``,
    `## Top Elevated Risk Markets`,
    ``,
    `| Symbol | Venue | Funding APR | Basis | Open Interest | Score | Verdict |`,
    `|---|---|---:|---:|---:|---:|---|`,
    ...topAlerts.map(
      (m) =>
        `| ${m.symbol} | ${m.exchangeName} | ${m.fundingAprPct >= 0 ? '+' : ''}${m.fundingAprPct}% | ${m.basisPct >= 0 ? '+' : ''}${m.basisPct}% | $${Math.round(m.openInterestUsd).toLocaleString('en-US')} | ${m.riskScore} | **${m.verdict}** |`
    ),
    ``,
    `## Active Prediction Markets (Polymarket Gamma Live)`,
    ``,
    ...snapshot.predictionMarkets
      .slice(0, 6)
      .map(
        (pm) =>
          `- **${pm.question}** — YES \`${pm.yesProbabilityPct}%\` · 24h Vol \`$${pm.volume24hUsd.toLocaleString('en-US')}\``
      ),
    ``,
  ];
  return lines.join('\n');
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

async function main() {
  const startedAt = Date.now();
  const [solanaL1, perps, predictionMarkets] = await Promise.all([
    collectSolanaL1(),
    collectCoinGeckoSolanaPerps(),
    collectPolymarketEvents(),
  ]);

  const totalOiUsd = Number(perps.markets.reduce((s, m) => s + m.openInterestUsd, 0).toFixed(2));
  const totalVolume24hUsd = Number(perps.markets.reduce((s, m) => s + m.volume24hUsd, 0).toFixed(2));
  const blockCount = perps.markets.filter((m) => m.verdict === 'BLOCK').length;
  const cautionCount = perps.markets.filter((m) => m.verdict === 'CAUTION').length;
  const safeCount = perps.markets.length - blockCount - cautionCount;

  const snapshot = {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    collectDurationMs: Date.now() - startedAt,
    summary: {
      totalMarkets: perps.markets.length,
      totalExchanges: perps.exchanges.length,
      totalOpenInterestUsd: totalOiUsd,
      totalVolume24hUsd,
      blockCount,
      cautionCount,
      safeCount,
      predictionMarketsCount: predictionMarkets.length,
    },
    solanaL1,
    exchanges: perps.exchanges,
    markets: perps.markets,
    predictionMarkets,
  };

  const check = validateSnapshot(snapshot);
  if (!check.ok) {
    console.error('[FAIL-CLOSED] Snapshot validation failed; existing files preserved:', check.errors);
    process.exit(1);
  }

  writeAtomic(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + '\n');
  writeAtomic(BRIEF_PATH, buildDailyBrief(snapshot));

  console.log(
    JSON.stringify({
      ok: true,
      slot: solanaL1.slot,
      jlpAumUsd: solanaL1.jlpPool.aumUsd,
      custodies: solanaL1.jlpPool.custodyCount,
      markets: perps.markets.length,
      exchanges: perps.exchanges.length,
      predictionMarkets: predictionMarkets.length,
      blockCount,
      cautionCount,
      durationMs: snapshot.collectDurationMs,
    })
  );
}

main().catch((err) => {
  console.error('[FAIL-CLOSED] Collector error:', err?.message || err);
  process.exit(1);
});
