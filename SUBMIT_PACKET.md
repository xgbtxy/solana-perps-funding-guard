# 3-Minute Submission Packet — Solana Perps & Prediction Markets Track

Use the fields below directly on `hackathons.solana.com` (Pitch Video = Optional).

## Project Name
`Solana Perps Funding Guard`

## Tagline (<= 100 chars)
`Zero-dep Solana L1 perps funding, basis & prediction-market event-risk guard + 4-tool MCP server.`

## Public Links
- **GitHub Repository (MIT)**: `https://github.com/xgbtxy/solana-perps-funding-guard`
- **Live Interactive Terminal**: `https://xgbtxy.github.io/solana-perps-funding-guard/`
- **Live Data Snapshot JSON**: `https://xgbtxy.github.io/solana-perps-funding-guard/data/snapshot.json`
- **Official MCP Registry (Verified Live)**: `https://registry.modelcontextprotocol.io/v0.1/servers?search=solana-perps-funding-guard` (`io.github.xgbtxy/solana-perps-funding-guard`, `.mcpb` bundle)

## Problem & Solution (Copy-Paste Description)
Solana perpetual traders and autonomous trading agents routinely enter leveraged positions into crowded funding regimes, dislocated mark-vs-index bases, or imminent macro/crypto binary events without a unified pre-trade safety check.

**Solana Perps Funding Guard** is a zero-dependency, 100% read-only, keyless pre-trade risk engine, interactive dark-mode quant terminal, and standard JSON-RPC 2.0 stdio MCP server built specifically for the Solana Perps & Prediction Markets ecosystem:

1. **Direct Solana Mainnet-Beta L1 Verification**: Queries `api.mainnet-beta.solana.com` via `getSlot`, `getEpochInfo`, and `getMultipleAccounts` to verify Jupiter Perps & Drift V2 program liveness, decode Jupiter JLP Pool on-chain AUM (`$587.17M+`) and all 6 custody accounts + SPL vault token balances directly from raw bytes (with zero third-party SDK bloat).
2. **Live Solana Perp Funding & Basis Risk Engine**: Tracks `172` live Solana perpetual contracts (`$179M+` OI, `$426M+` 24h volume across Pacifica & GMX Perpetuals V2 Solana) and computes a transparent 0–100 pre-trade risk score (`SAFE` / `CAUTION` / `BLOCK`) across funding crowding, basis dislocation, liquidity depth, and sticky OI turnover.
3. **Cross-Market Prediction-Market Event Divergence**: Links live Polymarket Gamma crypto/macro event probabilities against Solana perp funding posture to alert traders and AI agents when binary event risk diverges from perp leverage crowding.
4. **Native AI Agent Readiness (4-Tool MCP Server)**: Ships a zero-dependency stdio MCP server (`audit_solana_perp_market`, `list_extreme_funding_alerts`, `compare_prediction_hedge`, `get_solana_perps_snapshot_health`) plus CLI and automated daily GitHub Actions snapshot refresh with fail-closed protection.

## Verification & Proof of Execution
- **Zero External Dependencies**: Pure Node.js 20+ ESM (`package.json` has 0 dependencies).
- **17/17 Automated Tests Passing**: Unit tests for fail-closed validation, deterministic risk scoring, live snapshot integrity, and real `child_process` MCP stdio E2E handshakes.
- **Automated CI & Pages**: GitHub Actions runs syntax checks, full test suite, Pages deployment, and daily fail-closed live data refresh.
