import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  annualizeFundingPct,
  computeBasisPct,
  scorePerpMarket,
  validateSnapshot,
  auditSolanaPerpMarket,
  listExtremeFundingAlerts,
  comparePredictionHedge,
  getSolanaPerpsSnapshotHealth,
} from '../lib/guard.mjs';
import { handleJsonRpcRequest, loadSnapshot, TOOLS } from '../mcp/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const liveSnapshot = loadSnapshot();

test('1. Live snapshot passes fail-closed validateSnapshot()', () => {
  const res = validateSnapshot(liveSnapshot);
  assert.equal(res.ok, true, `Unexpected validation errors: ${res.errors.join('; ')}`);
  assert.ok(liveSnapshot.solanaL1.slot > 0, 'Solana slot must be positive');
  assert.ok(liveSnapshot.markets.length >= 50, 'Should track live Solana perp markets');
  assert.ok(liveSnapshot.solanaL1.jlpPool.aumUsd > 0, 'JLP Pool AUM must be > 0');
  assert.ok(liveSnapshot.solanaL1.jlpPool.custodies.length >= 5, 'JLP Pool should have >= 5 custodies');
});

test('2. validateSnapshot() rejects empty markets, zero slot, and invalid timestamp', () => {
  const bad = {
    generatedAt: 'not-a-date',
    solanaL1: { slot: 0, jlpPool: {} },
    markets: [],
    predictionMarkets: null,
  };
  const res = validateSnapshot(bad);
  assert.equal(res.ok, false);
  assert.ok(res.errors.length >= 4);
});

test('3. annualizeFundingPct() converts 8h rate to annualized APR accurately', () => {
  assert.equal(annualizeFundingPct(0.01, 3), 10.95);
  assert.equal(annualizeFundingPct(-0.05, 3), -54.75);
  assert.equal(annualizeFundingPct(0, 3), 0);
});

test('4. computeBasisPct() computes mark-vs-index spread and handles fallback', () => {
  assert.equal(computeBasisPct(101, 100, 0), 1);
  assert.equal(computeBasisPct(99.5, 100, 0), -0.5);
  assert.equal(computeBasisPct(0, 0, 0.42), 0.42);
});

test('5. scorePerpMarket() classifies calm liquid market as SAFE', () => {
  const s = scorePerpMarket({
    fundingRatePct: 0.005,
    lastPrice: 100.05,
    indexPrice: 100.0,
    openInterestUsd: 5_000_000,
    volume24hUsd: 25_000_000,
    bidAskSpreadPct: 0.01,
  });
  assert.equal(s.verdict, 'SAFE');
  assert.ok(s.riskScore <= 34);
  assert.equal(
    s.riskScore,
    s.breakdown.fundingScore + s.breakdown.basisScore + s.breakdown.liquidityScore + s.breakdown.crowdingScore
  );
});

test('6. scorePerpMarket() classifies elevated funding + basis as CAUTION', () => {
  const s = scorePerpMarket({
    fundingRatePct: 0.06, // 65.7% APR -> 36 pts
    lastPrice: 100.5,
    indexPrice: 100.0, // 0.5% basis -> 16 pts
    openInterestUsd: 500_000,
    volume24hUsd: 1_000_000,
    bidAskSpreadPct: 0.02,
  });
  assert.equal(s.verdict, 'CAUTION');
  assert.ok(s.riskScore >= 35 && s.riskScore <= 64);
  assert.ok(s.flags.includes('EXTREME_FUNDING_APR'));
  assert.ok(s.flags.includes('ELEVATED_BASIS_SPREAD'));
});

test('7. scorePerpMarket() classifies extreme squeeze + critical basis + thin OI as BLOCK', () => {
  const s = scorePerpMarket({
    fundingRatePct: 0.12, // 131.4% APR -> 45 pts
    lastPrice: 103.0,
    indexPrice: 100.0, // 3% basis -> 30 pts
    openInterestUsd: 3_000, // thin -> 8 pts
    volume24hUsd: 500, // sticky -> 10 pts
    bidAskSpreadPct: 0.6, // wide -> 7 pts
  });
  assert.equal(s.verdict, 'BLOCK');
  assert.ok(s.riskScore >= 65);
  assert.equal(s.crowdingSide, 'LONG_CROWDED');
  assert.ok(s.flags.includes('CRITICAL_BASIS_DISLOCATION'));
  assert.ok(s.flags.includes('THIN_OPEN_INTEREST'));
});

test('8. auditSolanaPerpMarket() finds SOL and provides side guidance', () => {
  const res = auditSolanaPerpMarket(liveSnapshot, { query: 'SOL', side: 'LONG' });
  assert.equal(res.ok, true);
  assert.equal(res.primary.base, 'SOL');
  assert.ok(typeof res.primary.riskScore === 'number');
  assert.ok(['SAFE', 'CAUTION', 'BLOCK'].includes(res.primary.verdict));
  assert.ok(res.primary.sideGuidance.length > 0);
});

test('9. auditSolanaPerpMarket() returns structured error on unknown market', () => {
  const res = auditSolanaPerpMarket(liveSnapshot, { query: 'NONEXISTENT_PERP_XYZ_999' });
  assert.equal(res.ok, false);
  assert.ok(res.error.includes('No live Solana perpetual market'));
  assert.ok(Array.isArray(res.availableSamples));
});

test('10. listExtremeFundingAlerts() respects limit, minRiskScore, and descending sort', () => {
  const res = listExtremeFundingAlerts(liveSnapshot, { limit: 5, minRiskScore: 20 });
  assert.equal(res.ok, true);
  assert.ok(res.alerts.length <= 5);
  for (let i = 1; i < res.alerts.length; i++) {
    assert.ok(res.alerts[i - 1].riskScore >= res.alerts[i].riskScore);
  }
});

test('11. comparePredictionHedge() links live perp context with Polymarket events', () => {
  const res = comparePredictionHedge(liveSnapshot, { asset: 'BTC' });
  assert.equal(res.ok, true);
  assert.equal(res.asset, 'BTC');
  assert.ok(['LOW', 'MODERATE', 'HIGH'].includes(res.divergenceLevel));
  assert.ok(res.perpContext !== null);
  assert.ok(res.predictionMarkets.length > 0);
});

test('12. getSolanaPerpsSnapshotHealth() reports live slot, programsHealthy, and stale detection', () => {
  const fresh = getSolanaPerpsSnapshotHealth(liveSnapshot, Date.parse(liveSnapshot.generatedAt) + 60_000);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.freshnessStatus, 'FRESH');
  assert.equal(fresh.solanaL1.programsHealthy, true);

  const stale = getSolanaPerpsSnapshotHealth(liveSnapshot, Date.parse(liveSnapshot.generatedAt) + 12 * 3600_000);
  assert.equal(stale.freshnessStatus, 'STALE');
});

test('13. MCP handleJsonRpcRequest() supports initialize, ping, and tools/list (4 tools)', () => {
  const init = handleJsonRpcRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'solana-perps-funding-guard');

  const ping = handleJsonRpcRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(ping.result, {});

  const list = handleJsonRpcRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(list.result.tools.length, 4);
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    TOOLS.map((t) => t.name)
  );
});

test('14. MCP tools/call invokes all 4 read-only tools cleanly', () => {
  const calls = [
    { name: 'audit_solana_perp_market', arguments: { query: 'BTC', side: 'SHORT' } },
    { name: 'list_extreme_funding_alerts', arguments: { limit: 3, minRiskScore: 10 } },
    { name: 'compare_prediction_hedge', arguments: { asset: 'SOL' } },
    { name: 'get_solana_perps_snapshot_health', arguments: {} },
  ];
  for (let i = 0; i < calls.length; i++) {
    const resp = handleJsonRpcRequest({
      jsonrpc: '2.0',
      id: 10 + i,
      method: 'tools/call',
      params: calls[i],
    });
    assert.equal(resp.result.isError, false, `Tool ${calls[i].name} returned error`);
    const parsed = JSON.parse(resp.result.content[0].text);
    assert.equal(parsed.ok, true, `Tool ${calls[i].name} payload not ok`);
  }
});

test('15. MCP unknown tool and invalid JSON-RPC return standard error codes', () => {
  const unknown = handleJsonRpcRequest({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'does_not_exist', arguments: {} },
  });
  assert.equal(unknown.error.code, -32601);

  const invalid = handleJsonRpcRequest({ jsonrpc: '1.0', id: 100, method: 'ping' });
  assert.equal(invalid.error.code, -32600);
});

test('16. MCP stdio server E2E handshake & tool call over child_process', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_solana_perps_snapshot_health', arguments: {} } },
  ];
  for (const m of msgs) child.stdin.write(JSON.stringify(m) + '\n');
  child.stdin.end();

  await new Promise((resolve, reject) => {
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`MCP exited ${code}`))));
    child.on('error', reject);
  });

  assert.equal(responses.length, 2);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[1].id, 2);
  const health = JSON.parse(responses[1].result.content[0].text);
  assert.equal(health.ok, true);
  assert.ok(health.solanaL1.slot > 0);
});

test('17. server.json metadata is valid and description <= 100 chars', () => {
  const srv = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8'));
  assert.ok(srv.name && srv.version && srv.description);
  assert.ok(srv.description.length <= 100, `server.json description too long: ${srv.description.length}c`);
});
