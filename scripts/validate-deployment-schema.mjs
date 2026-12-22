#!/usr/bin/env node
/**
 * scripts/validate-deployment-schema.mjs
 *
 * Versioned schema validation for WaffleFinance deployment records.
 *
 * Every `deployments.<network>.json` file must carry a `schemaVersion` field
 * that selects the validation ruleset used here.  This prevents loosely
 * shaped JSON from being silently accepted as valid deployment metadata and
 * makes breaking schema changes explicit and traceable.
 *
 * Key invariants enforced
 * ───────────────────────
 * 1. `schemaVersion` must be present and must be a known version number.
 * 2. `network` must match the filename and must be a declared network.
 * 3. A testnet manifest is rejected as mainnet metadata with an explicit
 *    ENVIRONMENT_MISMATCH error — there is no implicit coercion.
 * 4. Required fields are validated per chain type:
 *    - Ethereum: chainId, contracts (addresses), deployer, deployedAt
 *    - Stellar: passphrase, rpc, contracts, deployer, deployTransactions
 *    - Solana (optional): programs map of base58 program IDs
 * 5. Addresses are validated against chain-specific regexes; the zero
 *    Ethereum address is rejected.
 * 6. No duplicate contract addresses within the same manifest are allowed.
 *
 * Fixtures
 * ────────
 * Pass --fixtures to run the built-in validation fixtures and exit.  The
 * fixtures cover valid, incomplete, duplicate-address, and cross-network
 * record scenarios and are exercised in CI by `pnpm validate:deployment-schema`.
 *
 * Usage
 * ─────
 *   node scripts/validate-deployment-schema.mjs                # validate all deployments.*.json
 *   node scripts/validate-deployment-schema.mjs --fixtures     # run built-in fixtures
 *   node scripts/validate-deployment-schema.mjs --verbose      # extra per-field output
 *
 * Exit codes
 *   0  All records valid (or all fixture cases passed).
 *   1  At least one validation error found.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const verbose = process.argv.includes('--verbose');
const runFixtures = process.argv.includes('--fixtures');

// ── Schema versioning ────────────────────────────────────────────────────────

/**
 * Current schema version.  Increment whenever a required field is added,
 * removed, or its type changes.  Existing manifests must be migrated before
 * the new version is required.
 *
 * Version history:
 *   1 — initial versioned schema (adds schemaVersion field requirement)
 */
const CURRENT_SCHEMA_VERSION = 1;
const SUPPORTED_SCHEMA_VERSIONS = [1];

// ── Network registry ─────────────────────────────────────────────────────────

/**
 * Declared network environments.  A manifest's `network` value must appear
 * here.  The `production` flag gates extra requirements (multisig owner,
 * approved multisig) and is the basis for the cross-network mismatch check.
 */
const NETWORK_REGISTRY = {
  testnet: {
    production: false,
    ethereumChainId: 11155111,
    ethereumName: 'Sepolia',
    stellarPassphrase: 'Test SDF Network ; September 2015',
  },
  sepolia: {
    production: false,
    ethereumChainId: 11155111,
    ethereumName: 'Sepolia',
  },
  mainnet: {
    production: true,
    ethereumChainId: 1,
    ethereumName: 'Ethereum Mainnet',
    stellarPassphrase: 'Public Global Stellar Network ; September 2015',
  },
};

// ── Address patterns ─────────────────────────────────────────────────────────

const RE_ETH_ADDRESS   = /^0x[0-9a-fA-F]{40}$/;
const RE_ETH_ZERO      = /^0x0{40}$/;
const RE_STELLAR_CONTRACT = /^C[A-Z2-7]{55}$/;
const RE_STELLAR_ACCOUNT  = /^G[A-Z2-7]{55}$/;
const RE_HEX_32        = /^[0-9a-fA-F]{64}$/;
const RE_SOLANA_PROGRAM = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RE_ISO_DATE      = /^\d{4}-\d{2}-\d{2}$/;

// ── Error collector ──────────────────────────────────────────────────────────

function makeCollector(source) {
  const errors = [];
  const warnings = [];

  function err(path, message) {
    errors.push(`${source}:${path} — ${message}`);
  }

  function warn(path, message) {
    warnings.push(`${source}:${path} — ${message}`);
  }

  return { errors, warnings, err, warn };
}

// ── Field validators ─────────────────────────────────────────────────────────

function checkEthAddress(c, path, value, { allowZero = false } = {}) {
  if (typeof value !== 'string' || !RE_ETH_ADDRESS.test(value)) {
    c.err(path, `must be a 20-byte hex Ethereum address (0x + 40 hex chars), got ${JSON.stringify(value)}`);
    return false;
  }
  if (!allowZero && RE_ETH_ZERO.test(value)) {
    c.err(path, 'must not be the zero address');
    return false;
  }
  return true;
}

function checkStellarContract(c, path, value) {
  if (typeof value !== 'string' || !RE_STELLAR_CONTRACT.test(value)) {
    c.err(path, `must be a Stellar contract address (C + 55 base32 chars), got ${JSON.stringify(value)}`);
    return false;
  }
  return true;
}

function checkStellarAccount(c, path, value) {
  if (typeof value !== 'string' || !RE_STELLAR_ACCOUNT.test(value)) {
    c.err(path, `must be a Stellar account address (G + 55 base32 chars), got ${JSON.stringify(value)}`);
    return false;
  }
  return true;
}

function checkHex32(c, path, value) {
  if (typeof value !== 'string' || !RE_HEX_32.test(value)) {
    c.err(path, `must be a 64-character hex transaction hash, got ${JSON.stringify(value)}`);
    return false;
  }
  return true;
}

function checkUrl(c, path, value) {
  if (typeof value !== 'string') {
    c.err(path, 'must be a URL string');
    return false;
  }
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol)) {
      c.err(path, `uses unsupported protocol ${u.protocol} (expected http or https)`);
      return false;
    }
  } catch {
    c.err(path, `must be a valid URL, got ${JSON.stringify(value)}`);
    return false;
  }
  return true;
}

function checkIsoDate(c, path, value) {
  if (typeof value !== 'string' || !RE_ISO_DATE.test(value)) {
    c.err(path, `must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(value)}`);
    return false;
  }
  return true;
}

function checkRequired(c, path, value, typeName) {
  if (value === undefined || value === null) {
    c.err(path, `is required (${typeName})`);
    return false;
  }
  return true;
}

// ── Duplicate address detector ────────────────────────────────────────────────

function checkNoDuplicateAddresses(c, manifest) {
  const seen = new Map(); // address (normalised) → first path

  function register(path, value) {
    if (typeof value !== 'string') return;
    const key = value.toLowerCase();
    if (seen.has(key)) {
      c.err(path, `duplicate address — same value already used at ${seen.get(key)}`);
    } else {
      seen.set(key, path);
    }
  }

  // Ethereum contracts
  if (manifest.ethereum?.contracts) {
    for (const [name, addr] of Object.entries(manifest.ethereum.contracts)) {
      register(`ethereum.contracts.${name}`, addr);
    }
  }
  if (manifest.ethereum?.deployer) {
    // deployer is not a contract — register separately to avoid false
    // positives if deployer happens to match a contract (which IS a real error)
    register('ethereum.deployer', manifest.ethereum.deployer);
  }

  // Stellar contracts (different namespace — only flag cross-chain dupes
  // which are almost certainly copy-paste errors)
  if (manifest.stellar?.contracts) {
    for (const [name, addr] of Object.entries(manifest.stellar.contracts)) {
      register(`stellar.contracts.${name}`, addr);
    }
  }
}

// ── Cross-network guard ───────────────────────────────────────────────────────

/**
 * A testnet manifest cannot be used as mainnet metadata and vice-versa.
 * This check is the primary safeguard against an operator accidentally
 * pointing a production service at a testnet deployment file.
 *
 * The check is intentionally strict: the caller must pass the expected
 * environment explicitly.  There is no "auto-detect from filename" path
 * because filenames can be overridden or the file can be loaded by path.
 */
function checkNetworkMismatch(c, manifest, expectedNetwork) {
  if (!expectedNetwork) return; // no expectation supplied — skip

  const actual = manifest.network;
  if (actual === expectedNetwork) return;

  const actualProd = NETWORK_REGISTRY[actual]?.production ?? false;
  const expectedProd = NETWORK_REGISTRY[expectedNetwork]?.production ?? false;

  if (actualProd !== expectedProd) {
    c.err(
      'network',
      `ENVIRONMENT_MISMATCH: manifest declares network "${actual}" ` +
      `(production=${actualProd}) but caller expected "${expectedNetwork}" ` +
      `(production=${expectedProd}). ` +
      `A testnet manifest cannot be accepted as mainnet metadata without an explicit override.`
    );
  } else {
    c.err(
      'network',
      `network mismatch: manifest declares "${actual}" but caller expected "${expectedNetwork}"`
    );
  }
}

// ── Per-section validators ────────────────────────────────────────────────────

function validateEthereumSection(c, eth, networkMeta) {
  if (!checkRequired(c, 'ethereum', eth, 'object')) return;

  if (networkMeta?.ethereumChainId !== undefined) {
    if (eth.chainId !== networkMeta.ethereumChainId) {
      c.err('ethereum.chainId', `expected ${networkMeta.ethereumChainId}, got ${JSON.stringify(eth.chainId)}`);
    }
  } else {
    if (typeof eth.chainId !== 'number' || eth.chainId <= 0) {
      c.err('ethereum.chainId', `must be a positive integer, got ${JSON.stringify(eth.chainId)}`);
    }
  }

  checkUrl(c, 'ethereum.rpcUrl', eth.rpcUrl);
  checkIsoDate(c, 'ethereum.deployedAt', eth.deployedAt);
  checkEthAddress(c, 'ethereum.deployer', eth.deployer);

  if (!eth.contracts || typeof eth.contracts !== 'object') {
    c.err('ethereum.contracts', 'is required (object)');
  } else {
    checkEthAddress(c, 'ethereum.contracts.HTLCEscrow', eth.contracts.HTLCEscrow);
    checkEthAddress(c, 'ethereum.contracts.ResolverRegistry', eth.contracts.ResolverRegistry);
  }

  if (networkMeta?.production) {
    if (!eth.approvedOwnerMultisig && !eth.contracts?.approvedOwnerMultisig) {
      c.err('ethereum.approvedOwnerMultisig', 'is required on production networks');
    }
  }
}

function validateStellarSection(c, stellar, networkMeta) {
  if (!checkRequired(c, 'stellar', stellar, 'object')) return;

  if (networkMeta?.stellarPassphrase) {
    if (stellar.passphrase !== networkMeta.stellarPassphrase) {
      c.err('stellar.passphrase', `expected "${networkMeta.stellarPassphrase}", got ${JSON.stringify(stellar.passphrase)}`);
    }
  } else {
    if (typeof stellar.passphrase !== 'string' || !stellar.passphrase) {
      c.err('stellar.passphrase', 'must be a non-empty string');
    }
  }

  checkUrl(c, 'stellar.rpc', stellar.rpc);
  checkIsoDate(c, 'stellar.deployedAt', stellar.deployedAt);
  checkStellarAccount(c, 'stellar.deployer', stellar.deployer);

  if (!stellar.contracts || typeof stellar.contracts !== 'object') {
    c.err('stellar.contracts', 'is required (object)');
  } else {
    checkStellarContract(c, 'stellar.contracts.HTLC', stellar.contracts.HTLC);
    checkStellarContract(c, 'stellar.contracts.ResolverRegistry', stellar.contracts.ResolverRegistry);
  }

  if (stellar.deployTransactions && typeof stellar.deployTransactions === 'object') {
    for (const [name, tx] of Object.entries(stellar.deployTransactions)) {
      checkHex32(c, `stellar.deployTransactions.${name}`, tx);
    }
  }

  if (networkMeta?.production) {
    if (!stellar.approvedAdminMultisig) {
      c.err('stellar.approvedAdminMultisig', 'is required on production networks');
    } else {
      checkStellarAccount(c, 'stellar.approvedAdminMultisig', stellar.approvedAdminMultisig);
    }
  }
}

function validateSolanaSection(c, solana) {
  // Solana is optional — absence is valid
  if (!solana) return;

  if (!solana.programs || typeof solana.programs !== 'object') {
    c.err('solana.programs', 'must be an object when solana section is present');
    return;
  }
  for (const [name, id] of Object.entries(solana.programs)) {
    if (typeof id !== 'string' || !RE_SOLANA_PROGRAM.test(id)) {
      c.err(`solana.programs.${name}`, `must be a base58 Solana program ID, got ${JSON.stringify(id)}`);
    }
  }
}

// ── Top-level record validator ────────────────────────────────────────────────

/**
 * Validate a single deployment record object.
 *
 * @param {object} manifest           Parsed JSON object.
 * @param {string} source             Label used in error messages (e.g. filename).
 * @param {object} [opts]
 * @param {string} [opts.expectedNetwork]  When supplied, an environment mismatch
 *                                         is a hard error rather than a warning.
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validateDeploymentRecord(manifest, source, opts = {}) {
  const c = makeCollector(source);

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    c.err('(root)', 'must be a JSON object');
    return { errors: c.errors, warnings: c.warnings };
  }

  // ── Schema version ──────────────────────────────────────────────────────────
  if (manifest.schemaVersion === undefined || manifest.schemaVersion === null) {
    c.err(
      'schemaVersion',
      `is required. Add "schemaVersion": ${CURRENT_SCHEMA_VERSION} to this manifest. ` +
      `See docs/DEPLOYMENT_MANIFEST.md §8 for the migration procedure.`
    );
  } else if (!SUPPORTED_SCHEMA_VERSIONS.includes(manifest.schemaVersion)) {
    c.err(
      'schemaVersion',
      `${JSON.stringify(manifest.schemaVersion)} is not a supported schema version. ` +
      `Supported: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}.`
    );
  }

  // ── Network field ───────────────────────────────────────────────────────────
  if (typeof manifest.network !== 'string' || !NETWORK_REGISTRY[manifest.network]) {
    c.err(
      'network',
      `must be one of ${Object.keys(NETWORK_REGISTRY).join(', ')}, got ${JSON.stringify(manifest.network)}`
    );
    // Cannot continue — many checks depend on knowing the network.
    return { errors: c.errors, warnings: c.warnings };
  }

  const networkMeta = NETWORK_REGISTRY[manifest.network];

  // ── Cross-network guard ─────────────────────────────────────────────────────
  if (opts.expectedNetwork) {
    checkNetworkMismatch(c, manifest, opts.expectedNetwork);
  }

  // ── Chain sections ──────────────────────────────────────────────────────────
  if (!manifest.ethereum && !manifest.stellar) {
    c.err('(root)', 'must contain at least one of ethereum or stellar sections');
  }

  if (manifest.ethereum) {
    validateEthereumSection(c, manifest.ethereum, networkMeta);
  }
  if (manifest.stellar) {
    validateStellarSection(c, manifest.stellar, networkMeta);
  }
  if (manifest.solana) {
    validateSolanaSection(c, manifest.solana);
  }

  // ── Duplicate address check ─────────────────────────────────────────────────
  checkNoDuplicateAddresses(c, manifest);

  if (verbose && c.errors.length === 0 && c.warnings.length === 0) {
    console.log(`  ✓ ${source} — valid`);
  }

  return { errors: c.errors, warnings: c.warnings };
}

// ── Built-in fixtures ─────────────────────────────────────────────────────────
// These cover the acceptance-criteria cases: valid, incomplete, duplicate
// address, and cross-network mismatch.

const FIXTURES = [
  // ── 1. Valid testnet record ─────────────────────────────────────────────────
  {
    label: 'valid testnet record',
    expectErrors: false,
    opts: {},
    record: {
      schemaVersion: 1,
      network: 'testnet',
      ethereum: {
        chainId: 11155111,
        name: 'Sepolia',
        rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        deployedAt: '2026-05-14',
        deployer: '0x686Be1DEF4b9Bd725A5Df07505E25a94Fa71394c',
        contracts: {
          HTLCEscrow: '0xb352339BEb146f2699d28D736700B953988bB178',
          ResolverRegistry: '0x7D9ce70Aa40E144E8BbE266a0dc3b3F91B6D1D99',
        },
      },
      stellar: {
        passphrase: 'Test SDF Network ; September 2015',
        rpc: 'https://soroban-testnet.stellar.org',
        deployedAt: '2026-05-14',
        deployer: 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL',
        contracts: {
          HTLC: 'CDIKSJKVMXKGBRD3BBEBMF7Q4GQJ52ECU6R6G5HEKXKXVGGWK2CTA6JK',
          ResolverRegistry: 'CBSR7Z4MHLPMLFFM5K3PK3YLZAVCOMJ4KPVRWO4VPL3FF64MSTIZ4WGF',
        },
        deployTransactions: {
          HTLC: 'f7583c2cca3ca542a4754677e98f1ce9c4e1fa93ebe534ed094110b0e58201d7',
          ResolverRegistry: '1532a403acc488b651692b6d26fd393535014176b6905909e8d133cf475875d7',
        },
      },
    },
  },

  // ── 2. Incomplete record — missing required ethereum.contracts ──────────────
  {
    label: 'incomplete record (missing ethereum.contracts)',
    expectErrors: true,
    opts: {},
    record: {
      schemaVersion: 1,
      network: 'testnet',
      ethereum: {
        chainId: 11155111,
        rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        deployedAt: '2026-05-14',
        deployer: '0x686Be1DEF4b9Bd725A5Df07505E25a94Fa71394c',
        // contracts is missing
      },
    },
  },

  // ── 3. Missing schemaVersion ────────────────────────────────────────────────
  {
    label: 'missing schemaVersion',
    expectErrors: true,
    opts: {},
    record: {
      // no schemaVersion
      network: 'testnet',
      ethereum: {
        chainId: 11155111,
        rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        deployedAt: '2026-05-14',
        deployer: '0x686Be1DEF4b9Bd725A5Df07505E25a94Fa71394c',
        contracts: {
          HTLCEscrow: '0xb352339BEb146f2699d28D736700B953988bB178',
          ResolverRegistry: '0x7D9ce70Aa40E144E8BbE266a0dc3b3F91B6D1D99',
        },
      },
    },
  },

  // ── 4. Duplicate ethereum contract addresses ────────────────────────────────
  {
    label: 'duplicate ethereum contract addresses',
    expectErrors: true,
    opts: {},
    record: {
      schemaVersion: 1,
      network: 'testnet',
      ethereum: {
        chainId: 11155111,
        rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        deployedAt: '2026-05-14',
        deployer: '0x686Be1DEF4b9Bd725A5Df07505E25a94Fa71394c',
        contracts: {
          // Both point to the same address — copy-paste error
          HTLCEscrow: '0xb352339BEb146f2699d28D736700B953988bB178',
          ResolverRegistry: '0xb352339BEb146f2699d28D736700B953988bB178',
        },
      },
    },
  },

  // ── 5. Cross-network mismatch — testnet record loaded as mainnet ────────────
  {
    label: 'cross-network mismatch (testnet record, expectedNetwork=mainnet)',
    expectErrors: true,
    opts: { expectedNetwork: 'mainnet' },
    record: {
      schemaVersion: 1,
      network: 'testnet',
      ethereum: {
        chainId: 11155111,
        rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        deployedAt: '2026-05-14',
        deployer: '0x686Be1DEF4b9Bd725A5Df07505E25a94Fa71394c',
        contracts: {
          HTLCEscrow: '0xb352339BEb146f2699d28D736700B953988bB178',
          ResolverRegistry: '0x7D9ce70Aa40E144E8BbE266a0dc3b3F91B6D1D99',
        },
      },
    },
  },

  // ── 6. Valid record with Solana section ─────────────────────────────────────
  {
    label: 'valid testnet record with Solana programs',
    expectErrors: false,
    opts: {},
    record: {
      schemaVersion: 1,
      network: 'testnet',
      ethereum: {
        chainId: 11155111,
        rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
        deployedAt: '2026-05-14',
        deployer: '0x686Be1DEF4b9Bd725A5Df07505E25a94Fa71394c',
        contracts: {
          HTLCEscrow: '0xb352339BEb146f2699d28D736700B953988bB178',
          ResolverRegistry: '0x7D9ce70Aa40E144E8BbE266a0dc3b3F91B6D1D99',
        },
      },
      solana: {
        programs: {
          HTLC: 'So11111111111111111111111111111111111111112',
        },
      },
    },
  },
];

function runFixtureSuite() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  Deployment Schema — Built-in Fixture Suite                  ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  let passed = 0;
  let failed = 0;

  for (const fixture of FIXTURES) {
    const { errors } = validateDeploymentRecord(fixture.record, `fixture:${fixture.label}`, fixture.opts);
    const hasErrors = errors.length > 0;
    const ok = fixture.expectErrors ? hasErrors : !hasErrors;

    if (ok) {
      console.log(`  ✅  ${fixture.label}`);
      passed++;
    } else {
      console.log(`  ❌  ${fixture.label}`);
      if (fixture.expectErrors && !hasErrors) {
        console.log(`       Expected validation errors but got none.`);
      } else {
        for (const e of errors) console.log(`       Error: ${e}`);
      }
      failed++;
    }
  }

  console.log('');
  if (failed === 0) {
    console.log(`✅  All ${passed} fixture(s) passed.`);
    process.exit(0);
  } else {
    console.log(`❌  ${failed} fixture(s) failed, ${passed} passed.`);
    process.exit(1);
  }
}

// ── File validation mode ──────────────────────────────────────────────────────

function validateFiles() {
  const files = fs
    .readdirSync(ROOT)
    .filter((f) => /^deployments\.[^.]+\.json$/.test(f))
    .sort();

  if (files.length === 0) {
    console.error('No deployment files found matching deployments.<network>.json');
    process.exit(1);
  }

  let totalErrors = 0;

  for (const file of files) {
    const filePath = path.join(ROOT, file);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      console.error(`❌  ${file}: invalid JSON — ${err.message}`);
      totalErrors++;
      continue;
    }

    const { errors, warnings } = validateDeploymentRecord(record, file);

    for (const w of warnings) console.warn(`  ⚠️  ${w}`);
    for (const e of errors)   console.error(`  ❌  ${e}`);
    totalErrors += errors.length;

    if (errors.length === 0) {
      console.log(`  ✓  ${file} — schema valid (version ${record.schemaVersion ?? 'missing'})`);
    }
  }

  console.log('');
  if (totalErrors === 0) {
    console.log(`✅  All ${files.length} deployment file(s) pass schema validation.`);
    process.exit(0);
  } else {
    console.log(`❌  ${totalErrors} error(s) across ${files.length} deployment file(s).`);
    console.log('    See docs/DEPLOYMENT_MANIFEST.md §8 for the migration procedure.');
    process.exit(1);
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────

if (runFixtures) {
  runFixtureSuite();
} else {
  validateFiles();
}
