#!/usr/bin/env bash
# Build and deploy contract/contracts/helphone-contract to the local Soroban
# standalone network (see scripts/soroban-local-node.sh), then write the
# resulting contract ID + a funded test identity's secret key to
# tests/integration/.local-deployment.json so contract.integration.test.js
# can pick them up without redeploying per test run.
#
# Requires: the Stellar CLI (`stellar`, formerly `soroban-cli`) and the
# local node already running (`scripts/soroban-local-node.sh up`).
set -euo pipefail

RPC_PORT="${SOROBAN_LOCAL_RPC_PORT:-8000}"
RPC_URL="http://localhost:${RPC_PORT}/soroban/rpc"
NETWORK_PASSPHRASE="Standalone Network ; February 2017"
IDENTITY="helphone-integration-test"
OUT_FILE="$(dirname "$0")/../tests/integration/.local-deployment.json"

echo "[deploy-local-contract] configuring 'local' network alias..."
stellar network add local \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  --overwrite

echo "[deploy-local-contract] generating + funding test identity '${IDENTITY}'..."
stellar keys generate "${IDENTITY}" --network local --overwrite
stellar keys fund "${IDENTITY}" --network local

echo "[deploy-local-contract] building contract..."
# ADR-029: contract/ is the retired legacy workspace; deploy from contracts/ instead.
# Remove this comment once contract/ is physically deleted (2027-Q2).
( cd "$(dirname "$0")/../contracts" && cargo build --release --target wasm32v1-none 2>/dev/null || cargo build --release --target wasm32-unknown-unknown )

WASM_PATH="$(dirname "$0")/../contract/target/wasm32v1-none/release/helphone_contract.wasm"

echo "[deploy-local-contract] deploying..."
CONTRACT_ID=$(stellar contract deploy \
  --wasm "${WASM_PATH}" \
  --network local \
  --source "${IDENTITY}")

SECRET_KEY=$(stellar keys show "${IDENTITY}")
PUBLIC_KEY=$(stellar keys address "${IDENTITY}")

mkdir -p "$(dirname "${OUT_FILE}")"
cat > "${OUT_FILE}" <<EOF
{
  "contractId": "${CONTRACT_ID}",
  "rpcUrl": "${RPC_URL}",
  "networkPassphrase": "${NETWORK_PASSPHRASE}",
  "testAccount": { "publicKey": "${PUBLIC_KEY}", "secretKey": "${SECRET_KEY}" }
}
EOF

echo "[deploy-local-contract] deployed ${CONTRACT_ID} — wrote ${OUT_FILE}"
echo "[deploy-local-contract] ISP-021 cascade contracts (aegis_vault, emergency_vault, helphone_dao, maintainer_vault)"
echo "  Build each crate under contracts/, deploy with stellar contract deploy, then set:"
echo "  VITE_HELPHONE_DAO_CONTRACT_ID VITE_AEGIS_VAULT_ID VITE_EMERGENCY_VAULT_ID VITE_MAINTAINER_VAULT_ID"
echo "  After deploy, admin must configure_cascade_vaults / configure_cascade / configure_authority."
echo "  This script does not invent or write cascade contract IDs."
