/**
 * Deployment artifact validator.
 *
 * Validates `deployments.<network>.json` artifacts and cross-checks the
 * chain-specific identifiers that must stay synchronized across:
 *   - the deployment artifact itself,
 *   - environment example files (`.env.example`, `.env.<network>.example`),
 *   - operator documentation (`docs/OPERATIONS.md`).
 *
 * Explicit field mappings (no arbitrary string searching):
 *   EVM:      ethereum.contracts.HTLCEscrow, ethereum.contracts.ResolverRegistry, ethereum.deployer
 *   Soroban:  stellar.contracts.HTLC, stellar.contracts.ResolverRegistry, stellar.deployer,
 *             stellar.resolverRegistryConfig.stakeAsset
 *   Solana:   solana.programs.* program IDs
 *
 * Optional/unconfigured networks (e.g. Solana on testnet) are treated as valid
 * when absent from every source; a value present in only some sources is
 * reported as a disagreement naming the chain and artifact.
 *
 * Update procedure: when a deployment changes, update the artifact, the
 * matching env example, and docs/OPERATIONS.md in the same change, then run
 * `node scripts/validate-deployments.mjs` (part of the standard release check).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireEnv, checkCommand, requireFile } from './preflight.js';

const ETH_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ETH_ADDRESS = /^0x0{40}$/;
const STELLAR_CONTRACT = /^C[A-Z2-7]{55}$/;
const STELLAR_ACCOUNT = /^G[A-Z2-7]{55}$/;
const HEX_32 = /^[0-9a-fA-F]{64}$/;
const SOLANA_PROGRAM = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// Explicit mappings of identifiers that must stay synchronized across sources.
// Each entry: { chain, label, artifactPath, envKeys, docLabel }
// Doc labels are deliberately unique per identifier so the EVM and Soroban
// registries (or escrows) can never collide on one documentation label.
const SYNCED_IDENTIFIERS = {
  ethereum: [
    { label: 'HTLCEscrow', artifactPath: ['ethereum', 'contracts', 'HTLCEscrow'], envKeys: ['HTLC_ESCROW_ADDRESS', 'ETH_HTLC_ESCROW', 'ETH_HTLC_ESCROW_TESTNET'], docLabel: 'EVM HTLCEscrow' },
    { label: 'ResolverRegistry', artifactPath: ['ethereum', 'contracts', 'ResolverRegistry'], envKeys: ['RESOLVER_REGISTRY_ADDRESS', 'ETH_RESOLVER_REGISTRY', 'ETH_RESOLVER_REGISTRY_TESTNET'], docLabel: 'EVM ResolverRegistry' },
    { label: 'deployer', artifactPath: ['ethereum', 'deployer'], envKeys: ['ETH_DEPLOYER', 'ETH_DEPLOYER_TESTNET'], docLabel: 'EVM deployer' },
  ],
  stellar: [
    { label: 'HTLC', artifactPath: ['stellar', 'contracts', 'HTLC'], envKeys: ['STELLAR_HTLC_CONTRACT', 'SOROBAN_HTLC', 'SOROBAN_HTLC_TESTNET'], docLabel: 'Stellar HTLC' },
    { label: 'ResolverRegistry', artifactPath: ['stellar', 'contracts', 'ResolverRegistry'], envKeys: ['STELLAR_RESOLVER_REGISTRY', 'SOROBAN_RESOLVER_REGISTRY', 'SOROBAN_RESOLVER_REGISTRY_TESTNET'], docLabel: 'Stellar ResolverRegistry' },
    { label: 'deployer', artifactPath: ['stellar', 'deployer'], envKeys: ['STELLAR_DEPLOYER', 'STELLAR_DEPLOYER_TESTNET'], docLabel: 'Soroban deployer' },
    { label: 'stakeAsset', artifactPath: ['stellar', 'resolverRegistryConfig', 'stakeAsset'], envKeys: ['STELLAR_STAKE_ASSET', 'STELLAR_STAKE_ASSET_TESTNET'], docLabel: 'Stellar stakeAsset' },
  ],
  solana: [
    { label: 'HTLC', artifactPath: ['solana', 'programs', 'HTLC'], envKeys: ['SOLANA_HTLC_PROGRAM_ID', 'SOLANA_PROGRAM_ID', 'SOLANA_HTLC_PROGRAM_TESTNET'], docLabel: 'Solana HTLC program' },
    { label: 'ResolverRegistry', artifactPath: ['solana', 'programs', 'ResolverRegistry'], envKeys: ['SOLANA_RESOLVER_REGISTRY_PROGRAM_ID', 'SOLANA_RESOLVER_REGISTRY_PROGRAM_TESTNET'], docLabel: 'Solana ResolverRegistry program' },
  ],
};

const ENV_EXAMPLE_CANDIDATES = ['env.example', '.env.example', '.env.testnet.example', '.env.sepolia.example', '.env.mainnet.example'];
const OPERATIONS_DOC = path.join('docs', 'OPERATIONS.md');
const SOLANA_OPERATOR_GUIDE = path.join('docs', 'SOLANA_OPERATOR_GUIDE.md');

// Documented testnet exception: on non-production networks the upgrade
// authority may remain with the deployer key, but the artifact must record
// that exception explicitly so it is never mistaken for a multisig.
const TESTNET_AUTHORITY_EXCEPTION = 'deployer-key';
=======

const NETWORKS = {
  testnet: {
    ethereumChainId: 11155111,
    ethereumName: 'Sepolia',
    stellarPassphrase: 'Test SDF Network ; September 2015',
    stellarHorizon: 'https://horizon-testnet.stellar.org',
    stellarRpc: 'https://soroban-testnet.stellar.org',
  },
  sepolia: {
    ethereumChainId: 11155111,
    ethereumName: 'Sepolia',
  },
  mainnet: {
    ethereumChainId: 1,
    ethereumName: 'Ethereum Mainnet',
    stellarPassphrase: 'Public Global Stellar Network ; September 2015',
    stellarHorizon: 'https://horizon.stellar.org',
    production: true,
  },
};

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`${filePath}: invalid JSON (${error.message})`);
  }
}

function fail(errors, filePath, jsonPath, message) {
  errors.push(`${filePath}:${jsonPath} ${message}`);
}

function expectEqual(errors, filePath, jsonPath, actual, expected) {
  if (actual !== expected) {
    fail(errors, filePath, jsonPath, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectUrl(errors, filePath, jsonPath, value) {
  if (typeof value !== 'string') {
    fail(errors, filePath, jsonPath, 'must be a URL string');
    return;
  }

  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
      fail(errors, filePath, jsonPath, `uses unsupported URL protocol ${url.protocol}`);
    }
  } catch {
    fail(errors, filePath, jsonPath, `must be a valid URL, got ${JSON.stringify(value)}`);
  }
}

function expectEthereumAddress(errors, filePath, jsonPath, value) {
  if (typeof value !== 'string' || !ETH_ADDRESS.test(value)) {
    fail(errors, filePath, jsonPath, `must be a 20-byte Ethereum address, got ${JSON.stringify(value)}`);
    return;
  }

  if (ZERO_ETH_ADDRESS.test(value)) {
    fail(errors, filePath, jsonPath, 'must not be the zero address');
  }
}

function expectStellarContract(errors, filePath, jsonPath, value) {
  if (typeof value !== 'string' || !STELLAR_CONTRACT.test(value)) {
    fail(errors, filePath, jsonPath, `must be a Stellar contract address, got ${JSON.stringify(value)}`);
  }
}

function expectStellarAccount(errors, filePath, jsonPath, value) {
  if (typeof value !== 'string' || !STELLAR_ACCOUNT.test(value)) {
    fail(errors, filePath, jsonPath, `must be a Stellar account address, got ${JSON.stringify(value)}`);
  }
}

function expectHex32(errors, filePath, jsonPath, value) {
  if (typeof value !== 'string' || !HEX_32.test(value)) {
    fail(errors, filePath, jsonPath, `must be a 32-byte hex transaction hash, got ${JSON.stringify(value)}`);
  }
}

function expectPositiveIntegerString(errors, filePath, jsonPath, value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) {
    fail(errors, filePath, jsonPath, `must be a positive integer string, got ${JSON.stringify(value)}`);
  }
}

function getPath(obj, keys) {
  let current = obj;
  for (const key of keys) {
    if (current == null || typeof current !== 'object') {
      return undefined;
    }
    current = current[key];
  }
  return current;
}

function parseEnvFile(filePath) {
  const values = {};
  if (!fs.existsSync(filePath)) {
    return values;
  }
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      continue;
    }
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      // Strip an unquoted trailing comment ("KEY=value  # note") so the
      // documented value is not polluted by annotation text.
      const commentIndex = value.indexOf(' #');
      if (commentIndex !== -1) value = value.slice(0, commentIndex).trim();
      if (value.startsWith('#')) value = '';
    }
    values[match[1]] = value;
  }
  return values;
}

function readOperationsDoc() {
  if (!fs.existsSync(OPERATIONS_DOC)) {
    return null;
  }
  return fs.readFileSync(OPERATIONS_DOC, 'utf8');
}

// Extract a documented value for a label from OPERATIONS.md using an explicit
// `Label: value` or `Label = value` pattern (no arbitrary substring search).
function extractDocValue(doc, label) {
  if (!doc) {
    return undefined;
  }
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*(?:[-*]\\s*)?${escaped}\\s*[:=]\\s*\`?([^\`\\s]+)\`?`, 'm');
  const match = doc.match(pattern);
  return match ? match[1] : undefined;
}

function crossCheckIdentifiers(errors, filePath, artifact, envValues, doc) {
  for (const [chain, entries] of Object.entries(SYNCED_IDENTIFIERS)) {
    for (const entry of entries) {
      const artifactValue = getPath(artifact, entry.artifactPath);
      const envValue = entry.envKeys.map((key) => envValues[key]).find((v) => v !== undefined && v !== '');
      const docValue = extractDocValue(doc, entry.docLabel);

      const present = [artifactValue, envValue, docValue].filter((v) => v !== undefined && v !== '');
      if (present.length === 0) {
        // Optional/unconfigured network: absent everywhere is valid.
        continue;
      }

      const canonical = present[0];
      const sources = [
        ['deployment artifact', artifactValue],
        ['env example', envValue],
        ['docs/OPERATIONS.md', docValue],
      ];
      for (const [sourceName, value] of sources) {
        if (value === undefined || value === '') {
          fail(errors, filePath, `${chain}.${entry.label}`, `missing in ${sourceName} but set in another source (${JSON.stringify(canonical)})`);
        } else if (value !== canonical) {
          fail(errors, filePath, `${chain}.${entry.label}`, `disagrees with ${sourceName}: expected ${JSON.stringify(canonical)}, got ${JSON.stringify(value)}`);
        }
      }
    }
  }
}

function expectReadmeContains(errors, filePath, jsonPath, value) {
  if (!fs.existsSync('README.md') || typeof value !== 'string') {
    return;
  }

  const readme = fs.readFileSync('README.md', 'utf8');
  if (!readme.toLowerCase().includes(value.toLowerCase())) {
    fail(errors, filePath, jsonPath, `is not reflected in README.md deployed-contracts documentation`);
  }
}

function validateCombinedManifest(errors, filePath, artifact, expected) {
  if (!artifact.ethereum) {
    fail(errors, filePath, 'ethereum', 'section is required');
  } else {
    expectEqual(errors, filePath, 'ethereum.chainId', artifact.ethereum.chainId, expected.ethereumChainId);
    if (expected.ethereumName) {
      expectEqual(errors, filePath, 'ethereum.name', artifact.ethereum.name, expected.ethereumName);
    }
    expectUrl(errors, filePath, 'ethereum.rpcUrl', artifact.ethereum.rpcUrl);
    expectEthereumAddress(errors, filePath, 'ethereum.deployer', artifact.ethereum.deployer);
    expectEthereumAddress(errors, filePath, 'ethereum.contracts.HTLCEscrow', artifact.ethereum.contracts?.HTLCEscrow);
    expectEthereumAddress(errors, filePath, 'ethereum.contracts.ResolverRegistry', artifact.ethereum.contracts?.ResolverRegistry);
    expectReadmeContains(errors, filePath, 'ethereum.contracts.HTLCEscrow', artifact.ethereum.contracts?.HTLCEscrow);
    expectReadmeContains(errors, filePath, 'ethereum.contracts.ResolverRegistry', artifact.ethereum.contracts?.ResolverRegistry);
  }

  if (!artifact.stellar) {
    fail(errors, filePath, 'stellar', 'section is required');
    return;
  }

  expectEqual(errors, filePath, 'stellar.passphrase', artifact.stellar.passphrase, expected.stellarPassphrase);
  expectEqual(errors, filePath, 'stellar.horizon', artifact.stellar.horizon, expected.stellarHorizon);
  if (expected.stellarRpc) {
    expectEqual(errors, filePath, 'stellar.rpc', artifact.stellar.rpc, expected.stellarRpc);
  } else {
    expectUrl(errors, filePath, 'stellar.rpc', artifact.stellar.rpc);
  }
  expectStellarAccount(errors, filePath, 'stellar.deployer', artifact.stellar.deployer);
  expectStellarContract(errors, filePath, 'stellar.contracts.HTLC', artifact.stellar.contracts?.HTLC);
  expectStellarContract(errors, filePath, 'stellar.contracts.ResolverRegistry', artifact.stellar.contracts?.ResolverRegistry);
  expectReadmeContains(errors, filePath, 'stellar.contracts.HTLC', artifact.stellar.contracts?.HTLC);
  expectReadmeContains(errors, filePath, 'stellar.contracts.ResolverRegistry', artifact.stellar.contracts?.ResolverRegistry);

  for (const [name, txHash] of Object.entries(artifact.stellar.deployTransactions ?? {})) {
    expectHex32(errors, filePath, `stellar.deployTransactions.${name}`, txHash);
  }

  const registryConfig = artifact.stellar.resolverRegistryConfig;
  if (registryConfig) {
    expectStellarAccount(errors, filePath, 'stellar.resolverRegistryConfig.admin', registryConfig.admin);
    expectStellarContract(errors, filePath, 'stellar.resolverRegistryConfig.stakeAsset', registryConfig.stakeAsset);
    expectPositiveIntegerString(errors, filePath, 'stellar.resolverRegistryConfig.minStake', registryConfig.minStake);
    expectStellarAccount(errors, filePath, 'stellar.resolverRegistryConfig.slashBeneficiary', registryConfig.slashBeneficiary);
  }

  if (expected.production) {
    const approved = artifact.stellar.approvedAdminMultisig;
    if (approved === undefined) {
      fail(errors, filePath, 'stellar.approvedAdminMultisig', 'is required on production networks');
    } else {
      expectStellarAccount(errors, filePath, 'stellar.approvedAdminMultisig', approved);
      if (registryConfig && typeof registryConfig.admin === 'string' && typeof approved === 'string'
        && registryConfig.admin !== approved) {
        fail(
          errors,
          filePath,
          'stellar.resolverRegistryConfig.admin',
          `must match approved multisig ${approved}, got ${registryConfig.admin}`,
        );
      }
    }
  }
}

function validateHardhatManifest(errors, filePath, artifact, expected) {
  expectEqual(errors, filePath, 'chainId', artifact.chainId, expected.ethereumChainId);
  expectEthereumAddress(errors, filePath, 'deployer', artifact.deployer);
  expectEthereumAddress(errors, filePath, 'ethereum.htlcEscrow', artifact.ethereum?.htlcEscrow);
  expectEthereumAddress(errors, filePath, 'ethereum.resolverRegistry', artifact.ethereum?.resolverRegistry);
  expectEthereumAddress(errors, filePath, 'config.stakeAsset', artifact.config?.stakeAsset);
  expectPositiveIntegerString(errors, filePath, 'config.minStake', artifact.config?.minStake);

  if (artifact.config?.minSafetyDeposit !== undefined && !/^[0-9]+$/.test(String(artifact.config.minSafetyDeposit))) {
    fail(errors, filePath, 'config.minSafetyDeposit', 'must be a non-negative integer string');
  }

  validateOwnerPolicy(errors, filePath, artifact, expected);
  validateEscrowRegistryLinkage(errors, filePath, artifact);
}

// Production networks must record an approved multisig owner; testnets stay flexible.
function validateOwnerPolicy(errors, filePath, artifact, expected) {
  const owner = artifact.ethereum?.resolverRegistryOwner ?? artifact.config?.resolverRegistryOwner;
  const approved = artifact.config?.approvedOwnerMultisig ?? artifact.ethereum?.approvedOwnerMultisig;

  if (owner !== undefined) {
    expectEthereumAddress(errors, filePath, 'config.resolverRegistryOwner', owner);
  }

  if (approved !== undefined) {
    expectEthereumAddress(errors, filePath, 'config.approvedOwnerMultisig', approved);
  }

  if (!expected.production) {
    return;
  }

  if (owner === undefined) {
    fail(errors, filePath, 'config.resolverRegistryOwner', 'is required on production networks');
    return;
  }

  if (approved === undefined) {
    fail(errors, filePath, 'config.approvedOwnerMultisig', 'is required on production networks');
    return;
  }

  if (typeof owner === 'string' && typeof approved === 'string' && owner.toLowerCase() !== approved.toLowerCase()) {
    fail(
      errors,
      filePath,
      'config.resolverRegistryOwner',
      `must match approved multisig ${approved}, got ${owner}`,
    );
  }
}

// The escrow's registry reference is immutable, so a replacement escrow must
// point at the current registry and the manifest must record the migration.
function validateEscrowRegistryLinkage(errors, filePath, artifact) {
  const escrow = artifact.ethereum?.htlcEscrow;
  const registry = artifact.ethereum?.resolverRegistry;
  const linked = artifact.ethereum?.htlcEscrowRegistry ?? artifact.config?.htlcEscrowRegistry;

  if (linked !== undefined) {
    expectEthereumAddress(errors, filePath, 'ethereum.htlcEscrowRegistry', linked);
    if (typeof registry === 'string' && typeof linked === 'string' && linked.toLowerCase() !== registry.toLowerCase()) {
      fail(
        errors,
        filePath,
        'ethereum.htlcEscrowRegistry',
        `escrow is linked to ${linked} but manifest registry is ${registry}; migration is incomplete`,
      );
    }
  }

  const migration = artifact.ethereum?.escrowMigration;
  if (!migration) {
    return;
  }

  expectEthereumAddress(errors, filePath, 'ethereum.escrowMigration.previousEscrow', migration.previousEscrow);
  expectEthereumAddress(errors, filePath, 'ethereum.escrowMigration.newEscrow', migration.newEscrow);

  if (typeof escrow === 'string' && typeof migration.newEscrow === 'string'
    && escrow.toLowerCase() !== migration.newEscrow.toLowerCase()) {
    fail(
      errors,
      filePath,
      'ethereum.escrowMigration.newEscrow',
      `must match ethereum.htlcEscrow ${escrow}; migration is incomplete`,
    );
  }

  if (typeof migration.previousEscrow === 'string' && typeof migration.newEscrow === 'string'
    && migration.previousEscrow.toLowerCase() === migration.newEscrow.toLowerCase()) {
    fail(errors, filePath, 'ethereum.escrowMigration.newEscrow', 'must differ from previousEscrow');
  }

  if (migration.newOrderIntakeGated !== true) {
    fail(
      errors,
      filePath,
      'ethereum.escrowMigration.newOrderIntakeGated',
      'must be true so new orders are not routed to the wrong registry during migration',
    );
  }
}

// Redact an authority address while keeping enough characters to verify it
// against the expected value out-of-band.
function redactAuthority(authority) {
  if (typeof authority !== 'string' || authority.length === 0) {
    return '<none>';
  }
  if (authority.length <= 8) {
    return `${authority.slice(0, 2)}…`;
  }
  return `${authority.slice(0, 4)}…${authority.slice(-4)}`;
}

// Resolve the expected upgrade authority for a Solana program from an explicit
// input (artifact field, env var, or CLI option). Returns undefined when no
// expectation was supplied.
function resolveExpectedAuthority(artifact, programName, envValues, cliAuthority) {
  if (cliAuthority) {
    return cliAuthority;
  }
  const programEntry = artifact.solana?.programs?.[programName];
  if (programEntry && typeof programEntry === 'object' && programEntry.expectedUpgradeAuthority) {
    return programEntry.expectedUpgradeAuthority;
  }
  const perProgramEnv = envValues[`SOLANA_${programName.toUpperCase()}_UPGRADE_AUTHORITY`];
  if (perProgramEnv) {
    return perProgramEnv;
  }
  return envValues.SOLANA_UPGRADE_AUTHORITY;
}

// Verify deployed program metadata (program ID, executable status, upgrade
// authority) against the artifact and the explicit expected authority.
function validateSolanaProgramMetadata(errors, filePath, artifact, expected, envValues, cliAuthority, log) {
  const solana = artifact.solana;
  if (!solana) {
    return;
  }

  const programs = solana.programs ?? {};
  const metadata = solana.programMetadata ?? {};

  for (const [name, programId] of Object.entries(programs)) {
    const jsonPath = `solana.programs.${name}`;
    if (typeof programId !== 'string' || !SOLANA_PROGRAM.test(programId)) {
      fail(errors, filePath, jsonPath, `must be a Solana program ID, got ${JSON.stringify(programId)}`);
      continue;
    }

    const meta = metadata[name];
    const expectedAuthority = resolveExpectedAuthority(artifact, name, envValues, cliAuthority);

    // Program ID must match the on-chain metadata when recorded.
    if (meta && meta.programId !== undefined && meta.programId !== programId) {
      fail(
        errors,
        filePath,
        `solana.programMetadata.${name}.programId`,
        `must match solana.programs.${name} ${programId}, got ${JSON.stringify(meta.programId)}`,
      );
    }

    // Executable status must be verifiable and true.
    if (!meta || meta.executable === undefined) {
      fail(errors, filePath, `solana.programMetadata.${name}.executable`, 'is required to verify the deployed program is executable');
    } else if (meta.executable !== true) {
      fail(errors, filePath, `solana.programMetadata.${name}.executable`, `must be true, got ${JSON.stringify(meta.executable)}`);
    }

    const actualAuthority = meta?.upgradeAuthority;
    const authorityStatus = actualAuthority === undefined || actualAuthority === null || actualAuthority === ''
      ? 'missing'
      : (expectedAuthority && actualAuthority === expectedAuthority ? 'matches expected' : 'unexpected');

    if (log) {
      log(`Solana program ${name}: id=${programId} executable=${meta?.executable === true} authority=${redactAuthority(actualAuthority)} (${authorityStatus})`);
    }

    if (expected.production) {
      if (actualAuthority === undefined || actualAuthority === null || actualAuthority === '') {
        fail(errors, filePath, `solana.programMetadata.${name}.upgradeAuthority`, 'is required on production networks (authority is missing or unverifiable)');
        continue;
      }
      if (typeof actualAuthority !== 'string' || !SOLANA_PROGRAM.test(actualAuthority)) {
        fail(errors, filePath, `solana.programMetadata.${name}.upgradeAuthority`, `must be a verifiable Solana address, got ${JSON.stringify(actualAuthority)}`);
        continue;
      }
      if (!expectedAuthority) {
        fail(errors, filePath, `solana.programMetadata.${name}.upgradeAuthority`, 'expected upgrade authority input is required on production networks');
        continue;
      }
      if (actualAuthority !== expectedAuthority) {
        fail(
          errors,
          filePath,
          `solana.programMetadata.${name}.upgradeAuthority`,
          `must match expected authority ${redactAuthority(expectedAuthority)}, got ${redactAuthority(actualAuthority)}`,
        );
      }
    } else {
      // Testnet exception: authority may remain with the deployer key, but the
      // artifact must record the exception explicitly.
      const exception = solana.authorityException ?? meta?.authorityException;
      if (exception !== undefined && exception !== TESTNET_AUTHORITY_EXCEPTION) {
        fail(
          errors,
          filePath,
          `solana.authorityException`,
          `unsupported testnet authority exception ${JSON.stringify(exception)}; expected ${JSON.stringify(TESTNET_AUTHORITY_EXCEPTION)}`,
        );
      }
      if (expectedAuthority && actualAuthority && actualAuthority !== expectedAuthority && exception !== TESTNET_AUTHORITY_EXCEPTION) {
        fail(
          errors,
          filePath,
          `solana.programMetadata.${name}.upgradeAuthority`,
          `must match expected authority ${redactAuthority(expectedAuthority)}, got ${redactAuthority(actualAuthority)} (or record the documented testnet exception)`,
        );
      }
    }
  }
}

function validateDeploymentArtifact(filePath, options = {}) {
  const artifact = readJson(filePath);
  const errors = [];
  const fileNetwork = path.basename(filePath).match(/^deployments\.([^.]+)\.json$/)?.[1];

  if (!fileNetwork) {
    fail(errors, filePath, 'filename', 'must match deployments.<network>.json');
    return errors;
  }

  const expected = NETWORKS[fileNetwork];
  if (!expected) {
    fail(errors, filePath, 'filename', `uses unsupported deployment network "${fileNetwork}"`);
    return errors;
  }

  expectEqual(errors, filePath, 'network', artifact.network, fileNetwork);

  if (artifact.stellar) {
    validateCombinedManifest(errors, filePath, artifact, expected);
  } else {
    validateHardhatManifest(errors, filePath, artifact, expected);
  }

  const envValues = {};
  for (const candidate of ENV_EXAMPLE_CANDIDATES) {
    Object.assign(envValues, parseEnvFile(candidate));
  }

  if (artifact.solana) {
    validateSolanaProgramMetadata(errors, filePath, artifact, expected, envValues, options.expectedAuthority, options.log);
  }

  const doc = readOperationsDoc();
  crossCheckIdentifiers(errors, filePath, artifact, envValues, doc);

  return errors;
}

function parseCliAuthority(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--expected-authority' && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (arg.startsWith('--expected-authority=')) {
      return arg.slice('--expected-authority='.length);
    }
  }
  return process.env.SOLANA_UPGRADE_AUTHORITY || undefined;
}

function main() {
  const cliAuthority = parseCliAuthority(process.argv.slice(2));
  const deploymentFiles = fs
    .readdirSync(process.cwd())
    .filter((fileName) => /^deployments\.[^.]+\.json$/.test(fileName))
    .sort();

  if (deploymentFiles.length === 0) {
    console.error('No deployment artifacts found. Expected at least one deployments.<network>.json file.');
    process.exit(1);
  }

  const errors = deploymentFiles.flatMap((filePath) =>
    validateDeploymentArtifact(filePath, { expectedAuthority: cliAuthority, log: console.log }),
  );

  if (errors.length > 0) {
    console.error('Deployment artifact validation failed:');
    for (const error of errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }

  console.log(`Validated ${deploymentFiles.length} deployment artifact(s): ${deploymentFiles.join(', ')}`);
}

export {
  validateDeploymentArtifact,
  validateSolanaProgramMetadata,
  redactAuthority,
  resolveExpectedAuthority,
  parseCliAuthority,
  TESTNET_AUTHORITY_EXCEPTION,
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
