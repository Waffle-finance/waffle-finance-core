import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  PreflightReport,
  WORKFLOWS,
  checkSdkBuild,
  checkServicePorts,
  checkToolchain,
  checkWorkspaceFiles,
  parseArgs,
  probePort,
  runPreflight,
  semverAtLeast,
} from '../dev-preflight.mjs';

// ── semverAtLeast ─────────────────────────────────────────────────────────────

test('semverAtLeast accepts equal versions', () => {
  assert.equal(semverAtLeast('22.5.0', '22.5.0'), true);
});

test('semverAtLeast accepts newer versions', () => {
  assert.equal(semverAtLeast('22.10.1', '22.5.0'), true);
  assert.equal(semverAtLeast('23.0.0', '22.5.0'), true);
});

test('semverAtLeast rejects older versions', () => {
  assert.equal(semverAtLeast('22.4.9', '22.5.0'), false);
  assert.equal(semverAtLeast('8.14.0', '8.15.0'), false);
});

test('semverAtLeast handles versions with a leading v', () => {
  assert.equal(semverAtLeast('v22.5.0', '22.5.0'), true);
});

// ── checkToolchain ────────────────────────────────────────────────────────────

test('checkToolchain passes current toolchains', () => {
  const report = new PreflightReport();
  checkToolchain(report, { node: '22.5.0', pnpm: '8.15.0' });
  assert.equal(report.ok, true);
  assert.equal(report.failures.length, 0);
});

test('checkToolchain fails an outdated node with a actionable fix message', () => {
  const report = new PreflightReport();
  checkToolchain(report, { node: '20.11.0', pnpm: '8.15.0' });
  assert.equal(report.ok, false);
  assert.ok(report.failures[0].message.includes('Node.js'));
  assert.ok(report.failures[0].fix.length > 0);
});

test('checkToolchain fails when pnpm is missing entirely', () => {
  const report = new PreflightReport();
  checkToolchain(report, { node: '22.5.0', pnpm: null });
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((f) => f.message.includes('pnpm')));
});

// ── checkWorkspaceFiles ───────────────────────────────────────────────────────

test('checkWorkspaceFiles fails on missing .env with a copy command', () => {
  const report = new PreflightReport();
  checkWorkspaceFiles(report, { envFile: false, modulesYaml: true, vitestBin: true });
  assert.equal(report.ok, false);
  const failure = report.failures.find((f) => f.message.includes('.env'));
  assert.ok(failure, 'expected a .env failure');
  assert.ok(failure.fix.includes('cp env.example .env'));
});

test('checkWorkspaceFiles fails on missing node_modules with an install command', () => {
  const report = new PreflightReport();
  checkWorkspaceFiles(report, { envFile: true, modulesYaml: false, vitestBin: false });
  assert.equal(report.ok, false);
  const failure = report.failures.find((f) => f.message.includes('node_modules'));
  assert.ok(failure, 'expected a node_modules failure');
  assert.ok(failure.fix.includes('pnpm install'));
});

test('checkWorkspaceFiles flags incomplete installs (vitest binary missing)', () => {
  const report = new PreflightReport();
  checkWorkspaceFiles(report, { envFile: true, modulesYaml: true, vitestBin: false });
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((f) => f.message.includes('vitest')));
});

test('checkWorkspaceFiles passes a fully provisioned workspace', () => {
  const report = new PreflightReport();
  checkWorkspaceFiles(report, { envFile: true, modulesYaml: true, vitestBin: true });
  assert.equal(report.ok, true);
});

// ── checkSdkBuild ──────────────────────────────────────────────────────────────

test('checkSdkBuild fails with the exact build command when dist/ is absent', () => {
  const report = new PreflightReport();
  checkSdkBuild(report, []);
  assert.equal(report.ok, false);
  const failure = report.failures[0];
  assert.ok(failure.message.includes('packages/sdk/dist'));
  assert.equal(failure.fix, 'pnpm --filter @wafflefinance/sdk build');
});

test('checkSdkBuild fails when subpath exports are missing from dist/', () => {
  const report = new PreflightReport();
  checkSdkBuild(report, ['index.js']);
  assert.equal(report.ok, false);
  assert.ok(report.failures[0].message.includes('secrets/index.js'));
});

test('checkSdkBuild passes when both required entry points exist', () => {
  const report = new PreflightReport();
  checkSdkBuild(report, ['index.js', 'secrets/index.js', 'secrets/index.d.ts']);
  assert.equal(report.ok, true);
});

// ── checkServicePorts ──────────────────────────────────────────────────────────

test('checkServicePorts warns (does not fail) when a service is already running', () => {
  const report = new PreflightReport();
  checkServicePorts(report, 'coordinator', { coordinator: true });
  assert.equal(report.ok, true, 'an occupied port must not fail preflight');
  assert.ok(report.warnings.some((w) => w.includes('coordinator')));
});

test('checkServicePorts passes when all workflow ports are free', () => {
  const report = new PreflightReport();
  checkServicePorts(report, 'full', { coordinator: false, relayer: false, frontend: false });
  assert.equal(report.ok, true);
});

test('checkServicePorts only checks the services required by the workflow', () => {
  const report = new PreflightReport();
  checkServicePorts(report, 'contracts', { coordinator: true });
  assert.equal(report.warnings.length, 0, 'contracts workflow binds no ports');
});

// ── probePort ──────────────────────────────────────────────────────────────────

test('probePort detects a listener on a bound loopback port', async () => {
  const server = createServer(() => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    assert.equal(await probePort(port, 500), true);
  } finally {
    server.close();
  }
});

test('probePort returns false for a closed port', async () => {
  assert.equal(await probePort(1, 300), false);
});

// ── parseArgs / WORKFLOWS ──────────────────────────────────────────────────────

test('parseArgs defaults to the full workflow', () => {
  assert.deepEqual(parseArgs([]), { workflow: 'full' });
});

test('parseArgs reads the --workflow flag', () => {
  assert.deepEqual(parseArgs(['--workflow', 'frontend']), { workflow: 'frontend' });
});

test('every workflow declares a deterministic, non-empty startup order', () => {
  for (const [name, def] of Object.entries(WORKFLOWS)) {
    assert.ok(Array.isArray(def.steps) && def.steps.length > 0, `${name} has steps`);
    assert.ok(Array.isArray(def.services), `${name} has services`);
  }
});

test('full workflow starts dependencies before dependents', () => {
  const steps = WORKFLOWS.full.steps.map((s) => s.replace(/VITE_API_BASE_URL=\S+ /, ''));
  assert.ok(steps.indexOf('pnpm coordinator:dev') < steps.indexOf('pnpm frontend:dev'));
  assert.ok(steps.indexOf('pnpm coordinator:dev') < steps.indexOf('pnpm relayer:dev'));
});

// ── runPreflight against a synthetic workspace ───────────────────────────────

test('runPreflight fails with an actionable message against an empty directory', async () => {
  const report = await runPreflight(
    // A definitely-empty temp dir: root checks will find no .env, no
    // node_modules, and no SDK dist.
    'Z:/definitely-not-a-real-waffle-root',
    'coordinator'
  );
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((f) => f.message.includes('.env')));
  assert.ok(report.failures.some((f) => f.message.includes('packages/sdk/dist')));
});
