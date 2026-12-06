#!/usr/bin/env node
/**
 * CLI for Solana Perps Funding Guard (read-only, zero dependencies).
 * Usage:
 *   perps-guard audit <SYMBOL> [--exchange <id>] [--side LONG|SHORT]
 *   perps-guard alerts [--limit 10] [--min-risk 20] [--min-oi 10000]
 *   perps-guard hedge [ASSET] [--keyword <text>]
 *   perps-guard health
 *   perps-guard mcp
 */

import {
  auditSolanaPerpMarket,
  listExtremeFundingAlerts,
  comparePredictionHedge,
  getSolanaPerpsSnapshotHealth,
} from '../lib/guard.mjs';
import { loadSnapshot, startStdioServer } from '../mcp/server.mjs';

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

const [, , cmd = 'health', ...rest] = process.argv;

if (cmd === 'mcp') {
  startStdioServer();
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log(`Solana Perps Funding Guard CLI (zero-dep, read-only)
Commands:
  audit <SYMBOL> [--exchange <id>] [--side LONG|SHORT]   Pre-trade risk audit for a Solana perp
  alerts [--limit 10] [--min-risk 20] [--min-oi 0]       Top extreme funding & basis risk alerts
  hedge [ASSET] [--keyword <term>]                       Compare perp risk vs live prediction markets
  health                                                 Solana L1 RPC slot, JLP Pool & snapshot freshness
  mcp                                                    Start JSON-RPC 2.0 stdio MCP server`);
} else {
  const { flags, positional } = parseFlags(rest);
  const snapshot = loadSnapshot();
  let output;
  if (cmd === 'audit') {
    output = auditSolanaPerpMarket(snapshot, {
      query: positional[0] || 'SOL',
      exchange: flags.exchange,
      side: flags.side,
    });
  } else if (cmd === 'alerts') {
    output = listExtremeFundingAlerts(snapshot, {
      limit: flags.limit ? Number(flags.limit) : 10,
      minRiskScore: flags['min-risk'] ? Number(flags['min-risk']) : 20,
      minOiUsd: flags['min-oi'] ? Number(flags['min-oi']) : 0,
      exchange: flags.exchange,
    });
  } else if (cmd === 'hedge') {
    output = comparePredictionHedge(snapshot, {
      asset: positional[0] || 'BTC',
      keyword: flags.keyword,
    });
  } else if (cmd === 'health') {
    output = getSolanaPerpsSnapshotHealth(snapshot);
  } else {
    console.error(`Unknown command: ${cmd}. Run "perps-guard help".`);
    process.exit(1);
  }
  console.log(JSON.stringify(output, null, 2));
}
