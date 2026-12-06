#!/usr/bin/env node
/**
 * Standard JSON-RPC 2.0 stdio MCP Server for Solana Perps Funding Guard.
 * Zero external dependencies. Read-only & keyless.
 * Supports both LSP/Content-Length framing and newline-delimited JSON-RPC messages.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditSolanaPerpMarket,
  listExtremeFundingAlerts,
  comparePredictionHedge,
  getSolanaPerpsSnapshotHealth,
} from '../lib/guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SNAPSHOT_PATH = path.resolve(__dirname, '..', 'docs', 'data', 'snapshot.json');

export const SERVER_INFO = Object.freeze({
  name: 'solana-perps-funding-guard',
  version: '1.0.0',
});

export const PROTOCOL_VERSION = '2024-11-05';

export const TOOLS = Object.freeze([
  {
    name: 'audit_solana_perp_market',
    description:
      'Audit a Solana perpetual contract for funding rate APR, mark-vs-index basis dislocation, open interest, leverage squeeze risk score (0-100), and deterministic SAFE/CAUTION/BLOCK verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Asset or contract symbol to audit (e.g. SOL, BTC, ETH, SOL-PERP_USDC).',
        },
        exchange: {
          type: 'string',
          description: 'Optional venue filter (e.g. pacifica, gmx-perpetuals-v2-solana).',
        },
        side: {
          type: 'string',
          enum: ['LONG', 'SHORT'],
          description: 'Optional intended trade side for crowding direction guidance.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_extreme_funding_alerts',
    description:
      'List top Solana perpetual markets with extreme annualized funding rates, basis spreads, or elevated pre-trade risk scores.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum number of alerts to return (1-50, default 10).',
        },
        minRiskScore: {
          type: 'number',
          description: 'Minimum risk score threshold (0-100, default 20).',
        },
        minOiUsd: {
          type: 'number',
          description: 'Minimum open interest in USD to filter out micro pools.',
        },
        exchange: {
          type: 'string',
          description: 'Optional venue filter.',
        },
      },
    },
  },
  {
    name: 'compare_prediction_hedge',
    description:
      'Compare Solana perp funding/basis posture against live prediction-market implied probabilities to detect cross-market event-risk divergence.',
    inputSchema: {
      type: 'object',
      properties: {
        asset: {
          type: 'string',
          description: 'Target perp asset (default BTC; e.g. BTC, SOL, ETH).',
        },
        keyword: {
          type: 'string',
          description: 'Optional keyword to filter prediction markets (e.g. fed, bitcoin, rate).',
        },
      },
    },
  },
  {
    name: 'get_solana_perps_snapshot_health',
    description:
      'Return live Solana Mainnet L1 RPC slot, Jupiter JLP Pool AUM & custody count, Drift/Jupiter program liveness, and snapshot freshness age.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
]);

export function loadSnapshot(snapshotPath = process.env.PERPS_GUARD_SNAPSHOT || DEFAULT_SNAPSHOT_PATH) {
  const raw = fs.readFileSync(snapshotPath, 'utf8');
  return JSON.parse(raw);
}

export function handleJsonRpcRequest(req, snapshotLoader = loadSnapshot) {
  if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: req?.id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }

  const { id, method, params } = req;

  // Notifications have no id and expect no response
  if (id === undefined && (method === 'notifications/initialized' || method?.startsWith('notifications/'))) {
    return null;
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};
    let snapshot;
    try {
      snapshot = snapshotLoader();
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Snapshot load error: ${err.message}` }) }],
        },
      };
    }

    let payload;
    if (toolName === 'audit_solana_perp_market') {
      payload = auditSolanaPerpMarket(snapshot, args);
    } else if (toolName === 'list_extreme_funding_alerts') {
      payload = listExtremeFundingAlerts(snapshot, args);
    } else if (toolName === 'compare_prediction_hedge') {
      payload = comparePredictionHedge(snapshot, args);
    } else if (toolName === 'get_solana_perps_snapshot_health') {
      payload = getSolanaPerpsSnapshotHealth(snapshot);
    } else {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: payload?.ok === false,
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      },
    };
  }

  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function startStdioServer(snapshotLoader = loadSnapshot) {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  function send(msg) {
    if (!msg) return;
    const json = JSON.stringify(msg);
    if (useContentLength) {
      const len = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function processBuffer() {
    while (buffer.length > 0) {
      const text = buffer.toString('utf8');
      if (text.startsWith('Content-Length:')) {
        useContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const header = buffer.subarray(0, headerEnd).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const len = Number(match[1]);
        const total = headerEnd + 4 + len;
        if (buffer.length < total) return;
        const body = buffer.subarray(headerEnd + 4, total).toString('utf8');
        buffer = buffer.subarray(total);
        try {
          const req = JSON.parse(body);
          send(handleJsonRpcRequest(req, snapshotLoader));
        } catch {
          send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }
      } else {
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString('utf8').trim();
        buffer = buffer.subarray(nl + 1);
        if (!line) continue;
        try {
          const req = JSON.parse(line);
          send(handleJsonRpcRequest(req, snapshotLoader));
        } catch {
          send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }
      }
    }
  }

  const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    if (buffer.length > MAX_BUFFER_BYTES) {
      buffer = Buffer.alloc(0);
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Frame exceeds 2MB safety bound' } });
      return;
    }
    processBuffer();
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStdioServer();
}
