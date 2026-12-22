#!/usr/bin/env bash
# Post-create setup for the WaffleFinance dev container.
# Installs pnpm, Foundry, and stellar-cli, then wires up the workspace.
set -euo pipefail

# Pinned Soroban toolchain versions — keep in sync with
# .github/workflows/soroban-contracts.yml (issue #1038).
RUST_TOOLCHAIN_VERSION="1.81.0"
WASM_TARGET="wasm32-unknown-unknown"
STELLAR_CLI_VERSION="22.0.1"

echo "==> Installing pnpm 8.15.0"
npm install -g pnpm@8.15.0

echo "==> Installing Foundry"
curl -L https://foundry.paradigm.xyz | bash
# foundryup writes to ~/.foundry/bin — add to PATH for this shell
export PATH="$HOME/.foundry/bin:$PATH"
foundryup

echo "==> Installing Rust toolchain ${RUST_TOOLCHAIN_VERSION}"
rustup toolchain install "${RUST_TOOLCHAIN_VERSION}" --profile minimal
rustup default "${RUST_TOOLCHAIN_VERSION}"

echo "==> Adding ${WASM_TARGET} target for Rust ${RUST_TOOLCHAIN_VERSION}"
rustup target add "${WASM_TARGET}" --toolchain "${RUST_TOOLCHAIN_VERSION}"

echo "==> Installing stellar-cli ${STELLAR_CLI_VERSION}"
cargo install --locked stellar-cli --version "${STELLAR_CLI_VERSION}" --features opt

echo "==> Toolchain versions"
rustc --version
cargo --version
stellar --version

echo "==> Installing workspace dependencies"
pnpm install

echo "==> Building shared SDK"
pnpm --filter @wafflefinance/sdk build

if [ ! -f .env ]; then
  echo "==> Creating .env from env.example (fill in secrets before running services)"
  cp env.example .env
fi

echo ""
echo "Dev container ready. See docs/DEVELOPMENT.md for next steps."