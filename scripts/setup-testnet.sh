#!/usr/bin/env sh
# Testnet setup (PRD §8, §11 `npm run setup`). Idempotent where the network allows.
# Creates/funds three identities, issues the mUSD test asset (7 decimals) and wraps
# it as a SEP-41 Stellar Asset Contract, uploads the vendored one-way-channel WASM
# and deploys the vendored channel factory. Writes .maven/testnet.json (gitignored).
set -eu
export PATH="$PATH:/c/Program Files (x86)/Stellar CLI:$HOME/.cargo/bin"
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VENDOR="$ROOT/contracts/vendor/one-way-channel"
NET=testnet
VENDOR_PIN=25dea1b303495a7a4184af7605bbb7671ff08da6
mkdir -p "$ROOT/.maven"
if [ ! -d "$VENDOR/.git" ]; then
  git clone --quiet https://github.com/stellar-experimental/one-way-channel.git "$VENDOR"
fi
git -C "$VENDOR" -c advice.detachedHead=false checkout --quiet "$VENDOR_PIN"

for k in maven-payer maven-provider maven-operator; do
  stellar keys address "$k" >/dev/null 2>&1 || stellar keys generate "$k" --network $NET --fund
done
PAYER=$(stellar keys address maven-payer)
PROVIDER=$(stellar keys address maven-provider)
OPERATOR=$(stellar keys address maven-operator)
ASSET="mUSD:$OPERATOR"

echo "== trustlines + mUSD issuance"
for k in maven-payer maven-provider; do
  stellar tx new change-trust --source "$k" --line "$ASSET" --network $NET --quiet >/dev/null 2>&1 || true
done
stellar tx new payment --source maven-operator --destination "$PAYER" --asset "$ASSET" --amount 100000000 --network $NET --quiet >/dev/null

echo "== SEP-41 asset contract"
TOKEN=$(stellar contract id asset --asset "$ASSET" --network $NET)
stellar contract asset deploy --asset "$ASSET" --source maven-operator --network $NET >/dev/null 2>&1 || true

echo "== build + upload channel wasm, deploy factory"
(cd "$VENDOR" && stellar contract build >/dev/null 2>&1)
CHANNEL_WASM="$VENDOR/target/wasm32v1-none/release/channel.wasm"
FACTORY_WASM="$VENDOR/target/wasm32v1-none/release/channel_factory.wasm"
CHANNEL_HASH=$(stellar contract upload --wasm "$CHANNEL_WASM" --source maven-operator --network $NET 2>/dev/null)
if [ -f "$ROOT/.maven/testnet.json" ] && grep -q "\"channelWasmHash\": \"$CHANNEL_HASH\"" "$ROOT/.maven/testnet.json"; then
  FACTORY=$(sed -n 's/.*"factory": "\(C[A-Z0-9]*\)".*/\1/p' "$ROOT/.maven/testnet.json")
else
  FACTORY=$(stellar contract deploy --wasm "$FACTORY_WASM" --source maven-operator --network $NET 2>/dev/null -- --admin "$OPERATOR" --wasm_hash "$CHANNEL_HASH")
fi
VENDOR_REV=$(git -C "$VENDOR" rev-parse HEAD)

cat > "$ROOT/.maven/testnet.json" <<JSON
{
  "network": "testnet",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "asset": { "code": "mUSD", "issuer": "$OPERATOR", "contract": "$TOKEN", "decimals": 7 },
  "identities": { "payer": "$PAYER", "provider": "$PROVIDER", "operator": "$OPERATOR" },
  "vendor": { "repo": "https://github.com/stellar-experimental/one-way-channel", "rev": "$VENDOR_REV" },
  "channelWasmHash": "$CHANNEL_HASH",
  "factory": "$FACTORY"
}
JSON
cat "$ROOT/.maven/testnet.json"
echo "== payer mUSD balance (base units)"
stellar contract invoke --id "$TOKEN" --source maven-payer --network $NET --send=no -- balance --id "$PAYER"
