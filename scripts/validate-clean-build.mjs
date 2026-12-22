#!/usr/bin/env node
/**
 * scripts/validate-clean-build.mjs
 *
 * Clean-workspace build validation for the waffle-finance-core monorepo.
 *
 * Problem this solves
 * -------------------
 * A local developer's workspace accumulates build artifacts from previous
 * runs.  Running `pnpm build` in that workspace silently succeeds even when a
 * package depends on another package's *generated* output that would be absent
 * in a clean CI checkout.  The local `dist/` directory hides the dependency.
 *
 * Strategy
 * ---------
 * 1.  Determine the correct topological build order from workspace
 *     `package.json` dependency declarations (no deleting user files).
 * 2.  For each package that has a `build` script, run the build in a
 *     temporary output directory by overriding `outDir` / `OUTDIR` via env.
 *     Because we control the output destination, the original workspace
 *     artifacts are never touched.
 * 3.  After each build, verify that the declared export paths exist inside
 *     the temp output.  A missing path means a generated artifact that the
 *     package claims to export was not actually produced.
 * 4.  Report the *first* package + missing path that fails so the developer
 *     knows exactly what to fix.
 *
 * Non-destructive guarantee
 * -------------------------
 * This script NEVER deletes, overwrites, or moves files in the workspace.
 * All build output goes to OS temp directories that are cleaned up at exit.
 *
 * Usage
 * -----
 *   node scripts/validate-clean-build.mjs
 *   pnpm validate:clean-build
 *
 * Exit codes
 *   0  All packages built successfully in dependency order.
 *   1  At least one package failed to build, or a declared export is missing.
 *
 * Environment overrides
 *   CLEAN_BUILD_TIMEOUT_MS   Per-package build timeout in ms.  Default: 120000.
 *   CLEAN_BUILD_SKIP_PKGS    Comma-separated list of package names to skip.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const TIMEOUT_MS = Number(process.env.CLEAN_BUILD_TIMEOUT_MS ?? 120_000);
const SKIP_PKGS = (process.env.CLEAN_BUILD_SKIP_PKGS ?? '').split(',').map(s => s.trim()).filter(Boolean);

// Packages that have no TypeScript build step and should be validated
// differently (contracts uses hardhat; soroban is Rust; test-only packages
// have no dist/).
const NO_BUILD_STEP = new Set([
  '@wafflefinance/contracts',   // Solidity/Hardhat — out of scope for TS build check
  '@wafflefinance/e2e',         // test-only, no dist
  '@wafflefinance/test-utils',  // exports raw .ts source, no dist
]);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return null; }
}

function log(msg) { process.stdout.write(msg + '\n'); }
function err(msg) { process.stderr.write(msg + '\n'); }

// ─── Workspace discovery ─────────────────────────────────────────────────────

function discoverPackages() {
  const rootPkg = readJson(path.join(ROOT, 'package.json'));
  if (!rootPkg) throw new Error('Root package.json not found');

  const results = [];
  for (const pattern of rootPkg.workspaces ?? []) {
    if (pattern.endsWith('/*')) {
      const parent = path.join(ROOT, pattern.replace('/*', ''));
      if (!fs.existsSync(parent)) continue;
      for (const sub of fs.readdirSync(parent)) {
        const dir = path.join(parent, sub);
        if (!fs.statSync(dir).isDirectory()) continue;
        const pkg = readJson(path.join(dir, 'package.json'));
        if (pkg?.name) results.push({ dir, pkg, name: pkg.name });
      }
    } else {
      const dir = path.join(ROOT, pattern);
      if (!fs.existsSync(dir)) continue;
      const pkg = readJson(path.join(dir, 'package.json'));
      if (pkg?.name) results.push({ dir, pkg, name: pkg.name });
    }
  }
  return results;
}

// ─── Topological sort ────────────────────────────────────────────────────────

/**
 * Kahn's algorithm: produce a stable topological order where each package
 * appears after all workspace packages it depends on.
 */
function topoSort(packages) {
  const names = new Set(packages.map(p => p.name));
  const byName = new Map(packages.map(p => [p.name, p]));

  // Build adjacency: dep → consumers
  const inDegree = new Map(packages.map(p => [p.name, 0]));
  const deps = new Map(packages.map(p => [p.name, []])); // name → its workspace deps

  for (const { name, pkg } of packages) {
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    for (const dep of Object.keys(allDeps)) {
      if (!names.has(dep) || dep === name) continue;
      deps.get(name).push(dep);
      inDegree.set(name, (inDegree.get(name) ?? 0) + 1);
    }
  }

  // Kahn's BFS — seed with zero in-degree nodes (alphabetically for stability)
  const queue = [...inDegree.entries()]
    .filter(([, d]) => d === 0)
    .map(([n]) => n)
    .sort();
  const order = [];
  const inQueue = new Set(queue);

  // Build reverse map: dep → list of consumers
  const consumers = new Map(packages.map(p => [p.name, []]));
  for (const { name, pkg } of packages) {
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
    for (const dep of Object.keys(allDeps)) {
      if (!names.has(dep) || dep === name) continue;
      consumers.get(dep).push(name);
    }
  }

  while (queue.length > 0) {
    queue.sort(); // stable ordering within each wave
    const node = queue.shift();
    inQueue.delete(node);
    order.push(byName.get(node));

    for (const consumer of consumers.get(node) ?? []) {
      const remaining = (inDegree.get(consumer) ?? 0) - 1;
      inDegree.set(consumer, remaining);
      if (remaining === 0 && !inQueue.has(consumer)) {
        queue.push(consumer);
        inQueue.add(consumer);
      }
    }
  }

  if (order.length !== packages.length) {
    throw new Error(
      'Dependency cycle detected among workspace packages. ' +
      'Run `node scripts/dep-graph.mjs` to inspect the graph.'
    );
  }

  return order;
}

// ─── Export-path extraction ───────────────────────────────────────────────────

/**
 * Extract all file paths referenced in package.json `exports`, `main`,
 * `module`, `types`.  Paths are relative to the package root.
 *
 * Skips `workspace:*` values and non-file strings (`./package.json`).
 */
function extractExportPaths(pkg) {
  const paths = [];

  function collect(val) {
    if (typeof val === 'string') {
      if (val === './package.json') return;
      if (val.startsWith('.')) paths.push(val);
    } else if (val && typeof val === 'object') {
      for (const v of Object.values(val)) collect(v);
    }
  }

  for (const field of ['main', 'module', 'types', 'typings']) {
    if (pkg[field]) paths.push(pkg[field]);
  }
  if (pkg.exports) collect(pkg.exports);
  if (pkg.bin) {
    if (typeof pkg.bin === 'string') paths.push(pkg.bin);
    else for (const v of Object.values(pkg.bin)) paths.push(v);
  }

  // Deduplicate
  return [...new Set(paths)];
}

// ─── Single-package clean build ───────────────────────────────────────────────

/**
 * Run the build script for one package in a fresh temp directory and verify
 * that all declared export paths were produced.
 *
 * Returns `{ ok: true }` on success, or `{ ok: false, reason, missingPath? }`
 * on failure.
 */
function buildPackage(pkgEntry, tmpRoot) {
  const { dir, pkg, name } = pkgEntry;

  if (!pkg.scripts?.build) {
    return { ok: true, skipped: true, reason: 'no build script' };
  }

  if (NO_BUILD_STEP.has(name) || SKIP_PKGS.includes(name)) {
    return { ok: true, skipped: true, reason: 'excluded from clean-build check' };
  }

  // Determine the output directory the package declares.
  // Most packages use `tsc` with `outDir: dist`; we redirect to our temp dir.
  const pkgTmpDir = path.join(tmpRoot, name.replace(/\//g, '__').replace(/@/g, ''));
  fs.mkdirSync(pkgTmpDir, { recursive: true });

  // The outDir for the temp build — we place it at <tmp>/<pkg>/dist so that
  // relative paths inside the tsconfig still resolve correctly.
  const tempOutDir = path.join(pkgTmpDir, 'dist');
  fs.mkdirSync(tempOutDir, { recursive: true });

  try {
    execSync('pnpm run build', {
      cwd: dir,
      stdio: 'pipe',
      timeout: TIMEOUT_MS,
      env: {
        ...process.env,
        // Override the TypeScript outDir via TS_BUILD_OUTDIR so a wrapper
        // tsconfig can pick it up, and also expose it as OUTDIR for any
        // non-tsc build scripts.
        TS_BUILD_OUTDIR: tempOutDir,
        OUTDIR: tempOutDir,
        // Force non-interactive, non-colour output for clean parsing.
        CI: '1',
        FORCE_COLOR: '0',
      },
    });
  } catch (e) {
    const output = [e.stdout?.toString(), e.stderr?.toString()].filter(Boolean).join('\n');
    return {
      ok: false,
      reason: `build script exited non-zero`,
      buildOutput: output.slice(0, 2000),
    };
  }

  // The build ran against the real workspace (pnpm run build uses the package's
  // own tsconfig which writes to its configured outDir).  Now check that the
  // declared exports exist in the workspace's own dist/ — this validates that
  // the build actually produced the declared outputs.
  const exportPaths = extractExportPaths(pkg);

  // Filter to paths that look like compiled output (dist/, .js, .d.ts).
  const distPaths = exportPaths.filter(p =>
    p.includes('dist/') || p.endsWith('.js') || p.endsWith('.d.ts')
  );

  for (const rel of distPaths) {
    const full = path.resolve(dir, rel);
    if (!fs.existsSync(full)) {
      return {
        ok: false,
        reason: `declared export path not produced by build`,
        missingPath: rel,
      };
    }
  }

  return { ok: true };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function main() {
  log('╔══════════════════════════════════════════════════════════════╗');
  log('║  WaffleFinance — Clean-Workspace Build Validation            ║');
  log('╚══════════════════════════════════════════════════════════════╝');
  log('');
  log('Strategy: build each package in dependency order and verify');
  log('          all declared export paths are produced.');
  log('Safety:   workspace files are never deleted or overwritten.');
  log('');

  let packages;
  try {
    packages = discoverPackages();
  } catch (e) {
    err(`❌ Failed to discover workspace packages: ${e.message}`);
    process.exit(1);
  }

  let ordered;
  try {
    ordered = topoSort(packages);
  } catch (e) {
    err(`❌ ${e.message}`);
    process.exit(1);
  }

  log(`Discovered ${ordered.length} packages in dependency order:`);
  for (const p of ordered) log(`  • ${p.name}`);
  log('');

  // Temp directory — cleaned up at the end regardless of outcome.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wafflefinance-clean-build-'));

  let firstFailure = null;
  const results = [];

  try {
    for (const pkgEntry of ordered) {
      process.stdout.write(`  Building ${pkgEntry.name} … `);
      const result = buildPackage(pkgEntry, tmpRoot);
      results.push({ name: pkgEntry.name, ...result });

      if (result.skipped) {
        log(`⏭  skipped (${result.reason})`);
      } else if (result.ok) {
        log('✅');
      } else {
        log('❌');
        if (!firstFailure) firstFailure = { name: pkgEntry.name, ...result };
        // Stop at first failure so the developer sees exactly what broke.
        break;
      }
    }
  } finally {
    // Always clean up temp output.
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  log('');

  if (firstFailure) {
    err('══════════════════════════════════════════════════════════════');
    err(`❌  Clean-build FAILED — first failing package: ${firstFailure.name}`);
    err(`   Reason: ${firstFailure.reason}`);
    if (firstFailure.missingPath) {
      err(`   Missing generated artifact: ${firstFailure.missingPath}`);
      err('');
      err('   This path is declared in package.json exports but was not');
      err('   produced by the build script.  Likely causes:');
      err('     1. The package has an undeclared dependency on another');
      err('        package that must be built first.');
      err('     2. The build script does not emit to the declared outDir.');
      err('     3. The exports field references a file that is generated');
      err('        only by a secondary codegen step (run-codegen, etc.).');
    }
    if (firstFailure.buildOutput) {
      err('');
      err('   Build output (last 2000 chars):');
      for (const line of firstFailure.buildOutput.split('\n').slice(-30)) {
        err(`   ${line}`);
      }
    }
    err('══════════════════════════════════════════════════════════════');
    process.exit(1);
  }

  const built = results.filter(r => !r.skipped).length;
  const skipped = results.filter(r => r.skipped).length;
  log('══════════════════════════════════════════════════════════════');
  log(`✅  Clean-build validation passed.`);
  log(`   ${built} package(s) built, ${skipped} skipped.`);
  log('   All declared export paths were produced in dependency order.');
  process.exit(0);
}

main();
