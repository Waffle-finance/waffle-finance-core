# Solana Operator Guide

**Audience**: Platform engineers, SREs, node operators, and relayer maintainers deploying and operating WaffleFinance on Solana.

---

## Table of Contents

1. [Trust Model & Architecture](#trust-model--architecture)
2. [Contract Lifecycle & Anchor Deployment](#contract-lifecycle--anchor-deployment)
3. [Devnet Assumptions vs Production Readiness Gap Audit](#devnet-assumptions-vs-production-readiness-gap-audit)
4. [Settlement Flow & Transaction Lifecycle](#settlement-flow--transaction-lifecycle)
5. [Startup Validation and Production Gating](#startup-validation-and-production-gating)
6. [RPC Degradation & Multi-Endpoint Failover](#rpc-degradation--multi-endpoint-failover)
7. [Operations Checklist for Solana Settlement](#operations-checklist-for-solana-settlement)
8. [Incident Response & Recovery Procedures](#incident-response--recovery-procedures)

---

## Trust Model & Architecture

The WaffleFinance Solana HTLC program enforces the same mathematical atomicity guarantees as our Soroban and EVM smart contracts: locked assets can **only** move when a cryptographic condition is satisfied on-chain. Neither the coordinator, relayer, program deployer, nor any resolver has custodial control or unilateral power to move locked assets.

| Actor | Permitted Actions | Prohibited / Impossible Actions |
|---|---|---|
| **User (Maker / Locker)** | Create HTLC orders (`create_order`), claim with preimage, reclaim funds via `refund_order` strictly after timelock expiry | Claim without valid 32-byte preimage; refund before timelock expiry; drain other orders |
| **Beneficiary (Taker / Resolver)** | Claim locked assets (`claim_order`) by providing the valid SHA256 preimage before timelock expiry | Claim after timelock expiry; alter recipient address; withdraw unassociated funds |
| **Relayer / Submitter** | Submit signed transactions on behalf of users or automated solvers, batch priority fee compute instructions | Alter order parameters; sign unauthorized transactions; divert claimed tokens |
| **Coordinator** | Index on-chain state, relay secret preimages, match cross-chain swap legs | Sign on behalf of users; seize or hold escrowed assets |
| **Program Upgrade Authority** | Upgrade program bytecode (when authority is active) | Access or drain funds locked inside active Order PDAs |

### Key Architectural Invariants

1. **PDA-Based Escrow Isolation**: Each HTLC order is stored in its own Program-Derived Address (PDA) derived canonically via seeds `[b"order", hashlock_32_bytes]`. Each order is completely isolated with its own rent-exempt balance and independent token vault.
2. **Non-Custodial Atomicity**: The Solana HTLC program holds tokens directly in the Order PDA token account (or lamports directly in the Order PDA for native SOL). Funds can transition to exactly two terminal states:
   - `CLAIMED`: Beneficiary receives tokens/SOL upon presenting the exact SHA256 preimage (`sha256(preimage) == hashlock`) before `Clock::get()?.unix_timestamp >= timelock`.
   - `REFUNDED`: Original payer/creator receives tokens/SOL back after `Clock::get()?.unix_timestamp >= timelock`.
3. **Rent Reclamation**: Closing an order PDA returns its rent to a protocol-defined account, not automatically to the wallet that submits or pays transaction fees. `claim_order` returns rent to the order's recorded `sender`; `refund_order` returns it to the recorded `refund_address`. A third-party submitter must not be able to redirect either destination. The SDK derives these writable account metas from the order PDA data. This repository does not contain the Anchor program source, so the deployed program must independently constrain the claim destination to `order.sender` and the refund destination to `order.refund_address`.

---

## Contract Lifecycle & Anchor Deployment

### Phase 1: Verifiable Build

All Solana HTLC program artifacts deployed to testnet or mainnet must be built verifiably to allow open-source bytecode verification against GitHub commit SHAs.

```bash
cd solana
anchor build --verifiable
```

Run the automated Solana Anchor test suite:

```bash
anchor test
```

### Phase 2: Cluster Deployment

Deploy the compiled ELF binary (`wafflefinance_htlc.so`) using the Solana CLI:

```bash
# Testnet / Devnet deployment
solana program deploy \
  --url https://api.devnet.solana.com \
  --program-id target/deploy/wafflefinance_htlc-keypair.json \
  target/deploy/wafflefinance_htlc.so

# Mainnet-Beta deployment
solana program deploy \
  --url https://solana-mainnet.g.alchemy.com/v2/YOUR_API_KEY \
  --program-id target/deploy/wafflefinance_htlc-keypair.json \
  target/deploy/wafflefinance_htlc.so
```

Record the deployed Program Public Key.
- For devnet/testnet: Set `SOLANA_HTLC_PROGRAM_TESTNET` in your environment.
- For mainnet: Set `SOLANA_HTLC_PROGRAM_MAINNET` in your environment.

### Phase 3: Bytecode Verification

Verify the on-chain deployed bytecode against the source repository using `solana-verify`:

```bash
solana-verify verify-from-repo \
  --program-id <PROGRAM_ID> \
  https://github.com/Waffle-finance/waffle-finance-core \
  --mount-path solana
```

### Phase 4: Upgrade Authority Handover

For production deployments, the program upgrade authority must never remain on an engineer's single hot wallet. Transfer authority to a multi-signature safe (such as Squads Protocol) or revoke authority for an immutable deployment:

```bash
# Transfer upgrade authority to Squads multisig vault
solana program set-upgrade-authority <PROGRAM_ID> \
  --new-upgrade-authority <SQUADS_VAULT_ADDRESS>
```

### Phase 5: Deployment Verification (Program ID, Executable Status, Upgrade Authority)

Deployment validation must confirm three things against live cluster state before a release is considered complete:

1. **Program ID** — the deployed program account matches the expected program identifier.
2. **Executable status** — the account is owned by the BPF loader and marked executable.
3. **Upgrade authority** — the program data account's upgrade authority matches the expected authority.

Pass the expected authority explicitly so the check cannot silently pass on an unintended deployer key:

```bash
# Production release check (fails on missing, unexpected, or unverifiable authority)
SOLANA_DEPLOY_EXPECTED_UPGRADE_AUTHORITY=<SQUADS_VAULT_ADDRESS> \
SOLANA_DEPLOY_MODE=production \
  npm run solana:verify-deployment -- --program-id <PROGRAM_ID> --url <MAINNET_RPC_URL>
```

Validation output prints the program identifier and a **redacted** authority status (e.g. `Squads…7xQ2`), never the full key material or keypair paths.

**Failure policy:**

| Condition | Production mode | Testnet / Devnet mode |
|---|---|---|
| Program ID mismatch | **Fail** | Fail |
| Account not executable / wrong owner | **Fail** | Fail |
| Upgrade authority missing (immutable) | **Fail** unless explicitly expected as `none` | Warn |
| Upgrade authority unexpected | **Fail** | Warn |
| Upgrade authority unverifiable (RPC error, missing program data) | **Fail** | Warn |

**Testnet exception policy:** On devnet/testnet, the upgrade authority may legitimately remain on a disposable deployer key for iteration speed. In that mode the check emits a warning and records the observed authority in the deployment report, but does not block the release. The exception is *never* valid for mainnet-beta: a production deployment with an unexpected, missing, or unverifiable authority cannot pass the release check.

---

## Devnet Assumptions vs Production Readiness Gap Audit

Operating on Solana Devnet relies on multiple simplified assumptions that are invalid or dangerous in a production Mainnet environment. The following audit details the gaps and required mitigations.

| Operational Domain | Devnet Assumption | Mainnet-Beta Production Requirement | Gap & Risk Severity | Production Mitigation |
|---|---|---|---|---|
| **1. RPC Node Topology** | Single public RPC (`api.devnet.solana.com`). | Multi-endpoint private RPC pool (e.g. Helius, Triton, QuickNode, Alchemy) with automated health check failover. | **CRITICAL**: Public RPC is aggressively rate-limited (403/429) and subject to unannounced cluster resets. | Use `SolanaRpcProvider` with at least 2 independent paid RPC endpoints and active circuit breakers. |
| **2. Finality & Commitment** | `confirmed` commitment (~400-800ms) with near-zero reorg probability under devnet test loads. | `finalized` commitment (32+ slots, ~13s) for irreversible financial settlement, or confirmation depth tracking. | **CRITICAL**: Cross-chain swaps releasing funds on counterparty chains based on shallow `confirmed` slots risk double-spend via micro-forks. | Enforce `finalized` commitment before triggering counterparty chain unlocks, or require at least 32 confirmation slots. |
| **3. Priority Fees & Compute Budget** | Transactions with default 0 priority fee land consistently without latency. | Dynamic `ComputeBudgetProgram.setComputeUnitPrice` (micro-lamports per CU) sized to current network congestion. | **CRITICAL**: During high mainnet congestion, 0-priority-fee transactions are dropped, causing claim timeouts and financial loss. | Integrate dynamic priority fee estimation (`getPriorityFeeEstimate`) with upper fee caps per transaction. |
| **4. Token Mints & Decimals** | Devnet mock USDC mint (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`) with unverified decimals. | Official Circle USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) with strict 6-decimal verification, or Wrapped SOL (`So11111111111111111111111111111111111111112`). | **CRITICAL**: Locking mock devnet tokens in a mainnet swap causes total loss of funds. | Use SDK `MAINNET_TOKEN_MINTS` validation and `assessSolanaProductionReadiness()`. |
| **5. Associated Token Accounts (ATA)** | Recipient ATAs are assumed to be pre-created by developer scripts. | Beneficiary ATA may not exist on-chain; claims must handle ATA creation idempotently. | **HIGH**: Claims fail if beneficiary has never held the target token, bricking settlement until ATA is funded. | Include `createAssociatedTokenAccountIdempotent` instruction prior to claim instruction in the atomic transaction bundle. |
| **6. Rent Exemption & SOL Reserves** | Devnet faucet air-drops unlimited free SOL for account creation. | Operator and vault hot wallets require genuine SOL reserves for Order PDAs (~0.0025 SOL) and ATAs (~0.00204 SOL). | **HIGH**: Relayers run out of gas/rent, preventing new lock creation or automated claim submission. | Configure automated hot wallet balance monitoring and alerts when operator balance drops below 0.5 SOL. |
| **7. Wallet Cluster Safety** | Developer manually switches network in Phantom / Backpack / Solflare. | Client dApp checks connected wallet cluster / genesis hash to prevent cross-network submission. | **MEDIUM**: User on Devnet wallet sending funds to Mainnet program or vice versa fails or locks funds erroneously. | Enforce genesis hash matching (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` for mainnet-beta). |

---

## Settlement Flow & Transaction Lifecycle

The Solana cross-chain settlement flow proceeds through three deterministic phases:

```mermaid
sequenceDiagram
    autonumber
    participant Maker as Maker (User / Originator)
    participant Relayer as Relayer / Operator
    participant SolanaHTLC as Solana HTLC Program (Anchor)
    participant PeerChain as Counterparty Chain (Soroban / EVM)
    participant Taker as Taker / Resolver

    Note over Maker,SolanaHTLC: Phase 1: Lock Creation
    Maker->>SolanaHTLC: create_order(order_pda, beneficiary, hashlock, timelock, amount)
    SolanaHTLC-->>Maker: Funds locked in PDA (Status = ACTIVE)
    
    Note over SolanaHTLC,PeerChain: Phase 2: Cross-Chain Mirror Lock
    Relayer->>PeerChain: create_order on peer chain with same hashlock
    PeerChain-->>Relayer: Counterparty order active
    
    Note over Taker,SolanaHTLC: Phase 3: Settlement & Preimage Reveal
    Taker->>SolanaHTLC: claim_order(order_pda, preimage)
    SolanaHTLC->>SolanaHTLC: Verify sha256(preimage) == hashlock && time < timelock
    SolanaHTLC->>Taker: Release funds to Beneficiary ATA
    SolanaHTLC-->>Relayer: Emit ClaimEvent (Preimage revealed on-chain)
    
    Note over Relayer,PeerChain: Phase 4: Peer Chain Completion
    Relayer->>PeerChain: claim_order using revealed preimage
    PeerChain-->>Maker: Release peer funds to Maker
```

### Safety Timelock Calibration

To guarantee atomic settlement across chains with differing block times:
- **Solana Leg Timelock**: Set to $T_{counterparty} + \Delta_{buffer}$.
- **Minimum Buffer ($\Delta_{buffer}$)**: At least **15 minutes** (900 seconds) to account for Solana congestion spikes or counterparty chain finality delays.

---

## Startup Validation and Production Gating

The SDK provides programmatic readiness checks and gating functions to ensure applications and relayers fail fast if configured with unsafe devnet assumptions in a production environment.

### Programmatic Readiness Assessment

```typescript
import {
  assessSolanaProductionReadiness,
  assertSolanaProductionReady,
  SolanaProductionGatingError,
} from "@wafflefinance/sdk/solana";

const report = assessSolanaProductionReadiness({
  environment: "mainnet-beta",
  programId: process.env.SOLANA_HTLC_PROGRAM,
  rpcEndpoints: [
    "https://solana-mainnet.g.alchemy.com/v2/YOUR_KEY",
    "https://mainnet.helius-rpc.com/?api-key=YOUR_KEY",
  ],
  commitment: "finalized",
  hasPriorityFeeStrategy: true,
  tokenMints: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"], // Official Mainnet USDC
  strictProductionMode: true,
});

if (!report.isProductionReady) {
  console.error("Solana production readiness gating failed:", report.blockers);
  process.exit(1);
}
```

### Strict Gating Assertion

Call `assertSolanaProductionReady(options)` during relayer or coordinator service startup. If any blocking assumption is violated, it throws a structured `SolanaProductionGatingError` with all failed audit items.

### Pre-Submission Account Metadata Validation

To eliminate RPC simulation runtime errors, enable `validateBeforeSubmit` in `SolanaHTLCClient`:

```typescript
import { SolanaHTLCClient } from "@wafflefinance/sdk/solana";

const client = new SolanaHTLCClient({
  rpcUrl: "https://solana-mainnet.g.alchemy.com/v2/YOUR_KEY",
  programId: process.env.SOLANA_HTLC_PROGRAM!,
  commitment: "finalized",
  validateBeforeSubmit: true, // Enables pre-submission account & rent checks
});
```

---

## Supported Token Model

Solana tokens are not interchangeable: a mint, its token accounts, and the authority that signs for them must all belong to a supported token program. The HTLC program validates these relationships **before** any order state or token balance changes, so unsupported combinations fail with a stable error instead of failing deep inside instruction execution.

### Supported Token Program

| Token program | Support | Notes |
|---|---|---|
| SPL Token (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) | **Supported** | Default for all settlement mints (e.g. USDC, wrapped SOL). |
| Token-2022 / Token Extensions (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`) | **Unsupported** | Rejected explicitly; extensions (transfer fees, hooks, confidential transfers) are not modeled by the HTLC. |
| Native SOL (lamports, no mint) | **Supported** | Handled as lamports on the Order PDA; no token program involved. |

### Mint and Token-Account Ownership Rules

1. **Mint ownership** — the mint account must be owned by the supported SPL Token program. A mint owned by Token-2022 or any other program is rejected.
2. **Token-account ownership** — the vault and beneficiary token accounts must be owned by the supported SPL Token program and must be associated with the order's mint.
3. **Mint match** — the vault token account's `mint` field must equal the mint recorded in the order. A mismatched mint is rejected rather than silently transferring the wrong asset.
4. **Authority** — the vault token account's delegate/authority must be the Order PDA; a vault whose authority is a user or relayer wallet is rejected.
5. **Associated Token Account (ATA)** — the beneficiary ATA must be the canonical ATA derived from `(beneficiary, mint, SPL Token program)`. Non-canonical token accounts are rejected. If the ATA does not exist, the SDK prepends `createAssociatedTokenAccountIdempotent` to the claim transaction.

### Stable Error Codes

The program returns these stable error codes (and the SDK maps them to typed errors) for unsupported token configurations:

| Error code | Meaning | SDK error |
|---|---|---|
| `UnsupportedTokenProgram` | Mint or token account is owned by an unsupported token program (e.g. Token-2022). | `SolanaTokenProgramError` |
| `InvalidMintOwner` | Mint account owner is not the supported SPL Token program. | `SolanaTokenProgramError` |
| `MintMismatch` | Token account mint does not match the order's mint. | `SolanaTokenMismatchError` |
| `InvalidTokenAccountOwner` | Token account is not owned by the supported token program. | `SolanaTokenProgramError` |
| `InvalidVaultAuthority` | Vault token account authority is not the Order PDA. | `SolanaTokenAuthorityError` |
| `MissingAssociatedTokenAccount` | Beneficiary ATA does not exist and was not created in the transaction. | `SolanaAssociatedAccountError` |

All of the above are raised during account validation, so a rejected settlement leaves order state and token balances untouched.

---

## RPC Degradation & Multi-Endpoint Failover

Production deployments must never rely on a single Solana RPC endpoint. The `@wafflefinance/sdk` includes `SolanaRpcProvider` which manages a resilient multi-endpoint pool with automatic circuit breakers.

### Configuring Multi-Endpoint Failover

```typescript
import { createSolanaRpcProvider } from "@wafflefinance/sdk/solana";

const rpcProvider = createSolanaRpcProvider(
  [
    "https://solana-mainnet.g.alchemy.com/v2/YOUR_KEY",
    "https://mainnet.helius-rpc.com/?api-key=YOUR_KEY",
    "https://solana-rpc.quicknode.pro/YOUR_KEY",
  ],
  "finalized",
  {
    maxFailuresBeforeCooldown: 3,
    cooldownPeriodMs: 30_000,
    requestTimeoutMs: 10_000,
    retryAttemptsPerEndpoint: 2,
  }
);

// Resilient execution across failover pool
const slot = await rpcProvider.withFallback(
  (connection) => connection.getSlot("finalized"),
  "getSlot"
);
```

### RPC Health Metrics to Monitor

1. **Endpoint Consecutive Failures**: Alert when any endpoint exceeds 2 consecutive RPC timeouts.
2. **Fallback Activations**: Track count of failover events across secondary/tertiary providers.
3. **Slot Lag**: Alert if any RPC provider lags >20 slots behind network tip.

---

## Operations Checklist for Solana Settlement

All node operators and platform engineers must execute this checklist before enabling live production cross-chain volume on Solana.

### Phase 1: Pre-Deployment & Key Management
- [ ] **OP-SOL-01 (CRITICAL)**: Solana HTLC Anchor program compiled with `anchor build --verifiable` and verified on-chain via `solana-verify`.
- [ ] **OP-SOL-02 (CRITICAL)**: Program upgrade authority transferred to a multi-signature safe (e.g. Squads Protocol) or finalized.
- [ ] **OP-SOL-03 (CRITICAL)**: Relayer hot wallet private keys stored in AWS Secrets Manager or HashiCorp Vault; never in environment files or code.

### Phase 2: RPC Infrastructure & Failover
- [ ] **OP-SOL-04 (HIGH)**: Primary, secondary, and tertiary private RPC endpoints configured in `SolanaRpcProvider`.
- [ ] **OP-SOL-05 (HIGH)**: Websocket subscriptions (`wss://`) verified for real-time account change indexing.
- [ ] **OP-SOL-06 (MEDIUM)**: RPC latency, rate-limiting (429), and error rate alerting thresholds configured in Prometheus/Datadog.

### Phase 3: Token Mint & ATA Lifecycle
- [ ] **OP-SOL-07 (CRITICAL)**: Official SPL Token mint addresses validated against Mainnet token lists (e.g. Circle USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`).
- [ ] **OP-SOL-08 (HIGH)**: Idempotent ATA creation (`createAssociatedTokenAccountIdempotent`) included in claim transaction pipelines.
- [ ] **OP-SOL-09 (HIGH)**: Relayer hot wallet SOL balance monitored with automated low-balance alerts (`balance < 0.5 SOL`).

### Phase 4: Settlement Execution & Confirmation
- [ ] **OP-SOL-10 (CRITICAL)**: Dynamic priority fee pricing strategy (`ComputeBudgetProgram.setComputeUnitPrice`) enabled to prevent dropped transactions during congestion.
- [ ] **OP-SOL-11 (CRITICAL)**: Cross-chain counterparty release strictly requires `finalized` commitment (or 32+ confirmed slots).
- [ ] **OP-SOL-12 (HIGH)**: Order timelock durations include at least 15 minutes of safety buffer relative to counterparty chain timelocks.

### Phase 5: Incident Response & Recovery
- [ ] **OP-SOL-13 (HIGH)**: Automated refund monitoring worker active to reclaim expired HTLCs after timelock expiry.
- [ ] **OP-SOL-14 (MEDIUM)**: Runbooks established and drilled for Solana cluster halts or network degradation.

---

## Incident Response & Recovery Procedures

### 1. Reclaiming an Expired HTLC Order (Refund Flow)

If a counterparty fails to fulfill the cross-chain swap before timelock expiry, the locked funds can be refunded back to the originator:

```bash
# Verify order on-chain state and timelock
npx @wafflefinance/cli solana order-status --order-pda <ORDER_PDA>

# Submit refund transaction after timelock has elapsed
npx @wafflefinance/cli solana refund --order-pda <ORDER_PDA> --keypair <OPERATOR_KEYPAIR>
```

### 2. Handling Mainnet Network Congestion / Dropped Transactions

During periods of severe Solana network load, transactions with insufficient priority fees may expire in the validator pending pool without inclusion.

**Procedure**:
1. Check transaction status via `Connection.getSignatureStatus(sig)`.
2. If unconfirmed after 60 seconds (or blockhash expired):
   - Fetch fresh recent blockhash via `getLatestBlockhash("confirmed")`.
   - Re-estimate dynamic priority fee using 75th percentile micro-lamports per CU.
   - Re-sign and broadcast transaction with updated `ComputeBudgetProgram.setComputeUnitPrice`.

### 3. Missing Associated Token Account on Claim

If a claim transaction fails with `AccountNotInitialized` on the token recipient:
1. Prepend `createAssociatedTokenAccountIdempotent` instruction to the claim transaction.
2. Ensure fee payer has sufficient SOL to cover the ~0.00204 SOL ATA rent exemption.
3. Re-submit atomic transaction containing both ATA creation and HTLC claim instructions.

### 4. Unsupported Token Program or Mint Mismatch

If settlement fails with `UnsupportedTokenProgram`, `InvalidMintOwner`, `MintMismatch`, `InvalidTokenAccountOwner`, or `InvalidVaultAuthority`:
1. Confirm the mint is owned by the SPL Token program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`), not Token-2022.
2. Confirm the vault token account's mint and authority match the order.
3. Do **not** retry with a different token account; the order must be recreated with a supported mint. No funds have moved.

---

## Opt-In Devnet Settlement Run

The deterministic simulator validates protocol semantics but does not prove that the deployed Anchor program, a live RPC, and the SDK transaction builders interoperate. An opt-in devnet suite provides that integration check without making external RPC a prerequisite for every pull request.

### Running the Suite

The suite is **disabled by default**. Local and CI test commands make no network calls and require no funded wallets. To run it, opt in explicitly and point every input at devnet:

```bash
SOLANA_DEVNET_E2E=1 \
SOLANA_DEVNET_RPC_URL=https://api.devnet.solana.com \
SOLANA_DEVNET_WALLET_KEYPAIR=/path/to/devnet-keypair.json \
SOLANA_HTLC_PROGRAM_TESTNET=<DEVNET_PROGRAM_ID> \
  npm run test:e2e:devnet
```

### Safety Guards

1. **Explicit opt-in** — the suite skips unless `SOLANA_DEVNET_E2E=1` is set.
2. **Devnet-only inputs** — the RPC URL and wallet are validated to target devnet only (genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`). Mainnet or testnet endpoints abort the run before any transaction is signed.
3. **No key material in logs** — the run records transaction signatures and final order state only; private keys and keypair paths are never logged.
4. **Disposable order** — the suite creates a fresh order with a short timelock and exercises both the claim and refund paths, then closes the order.

### Cleanup and Timeout Guidance

- **Timeouts**: Each transaction waits up to 60 seconds for `confirmed` commitment. If a transaction is not confirmed, the run fails with the signature so it can be inspected on a block explorer.
- **Incomplete runs**: If a run aborts mid-flight, the disposable order may remain active. Either wait for its timelock to elapse and run the refund path, or record the Order PDA and reclaim it manually with the refund procedure above.
- **Wallet hygiene**: Use a dedicated devnet keypair funded only with devnet SOL. Never reuse a mainnet keypair for devnet runs.
- **Scheduling**: The suite may be triggered manually or on a schedule; it must never be wired into the default `npm test` or PR CI pipeline.

---

## Summary & References

- **Soroban Operator Guide**: [SOROBAN_OPERATOR_GUIDE.md](file:///c:/Users/DELL/Documents/GitHub/waffle-finance-coreAnorak/docs/SOROBAN_OPERATOR_GUIDE.md)
- **Architecture Overview**: [ARCHITECTURE.md](file:///c:/Users/DELL/Documents/GitHub/waffle-finance-coreAnorak/docs/ARCHITECTURE.md)
- **Release Contract**: [RELEASE_CONTRACT.md](file:///c:/Users/DELL/Documents/GitHub/waffle-finance-coreAnorak/docs/RELEASE_CONTRACT.md)
- **Operations Runbook**: [OPERATIONS.md](file:///c:/Users/DELL/Documents/GitHub/waffle-finance-coreAnorak/docs/OPERATIONS.md)
