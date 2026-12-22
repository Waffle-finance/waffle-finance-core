#!/usr/bin/env node
/**
 * scripts/check-import-boundaries.mjs
 *
 * Cross-package import boundary check for the waffle-finance-core monorepo.
 *
 * Problem this solves
 * -------------------
 * TypeScript path aliases and pnpm workspace links let one package import
 * another package's internal source files directly — bypassing the package's
 * declared `exports` map.  This coupling:
 *
 *   - Breaks published builds (consumers outside the monorepo cannot reach
 *     private paths).
 *   - Breaks independent package consumers who install from npm.
 *   - Hides real API surface: an internal helper becomes a de-facto public
 *     API, making refactoring painful.
 *
 * What this script does
 * ---------------------
 * 1. Reads every workspace package's declared `exports` map to build the set
 *    of publicly accessible subpaths.
 * 2. Scans TypeScript and JavaScript source files in every workspace package
 *    for import/require/export statements that reference another workspace
 *    package.
 * 3. Resolves each cross-package import specifier against the target package's
 *    `exports` map.
 * 4. Any import that cannot be matched to a declared export is a violation.
 * 5. Documents intentional exceptions (internal tooling, test fixtures) in a
 *    checked-in allowlist.
 *
 * Permitted exceptions (see BOUNDARY_EXCEPTIONS below)
 * ------------------------------------------------------
 * Some cross-package private path usage is intentional — for example, test
 * helpers that import test-only utilities that are deliberately not in the
 * public exports.  Such cases must be explicitly listed here with a reason.
 *
 * Usage
 * -----
 *   node scripts/check-import-boundaries.mjs
 *   pnpm validate:import-boundaries
 *
 * Exit codes
 *   0  No undeclared cross-package imports found.
 *   1  At least one undeclared import detected.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ─── Allowlist ────────────────────────────────────────────────────────────────

/**
 * Intentional exceptions to the import-boundary rule.
 *
 * Each entry has:
 *   fromPackage  — the package that contains the importing file
 *   toPackage    — the package being imported
 *   pathPattern  — regex or exact string that the import specifier matches
 *   reason       — human-readable explanation, mandatory
 *
 * HOW TO ADD AN EXCEPTION
 * -----------------------
 * Add an entry here when:
 *   - The import is from a test file that intentionally reaches test-only
 *     helpers not in the public exports (e.g. test-utils src exports).
 *   - The import is in a build/codegen script, not in runtime source.
 *   - The import crosses into a package that has no exports map (e.g.
 *     a package that intentionally exposes all source as a monorepo-internal
 *     library but is not published).
 *
 * To expose a currently private path publicly, add it to the target package's
 * `exports` field in `package.json` instead of adding it here.
 */
const BOUNDARY_EXCEPTIONS = [
  {
    fromPackage: '@wafflefinance/coordinator',
    toPackage: '@wafflefinance/test-utils',
    pathPattern: /^@wafflefinance\/test-utils\/src\//,
    reason:
      'coordinator tests import test-utils source directly because test-utils ' +
      'exports raw .ts source (no build step).  The exports map points to .ts ' +
      'files which are only valid under a Vitest/ts-node loader context, not for ' +
      'published consumers.  This is an intentional monorepo-internal coupling.',
  },
  {
    fromPackage: '@wafflefinance/relayer',
    toPackage: '@wafflefinance/test-utils',
    pathPattern: /^@wafflefinance\/test-utils\/src\//,
    reason: 'Same as coordinator — relayer test files reach test-utils source directly.',
  },
  {
    fromPackage: '@wafflefinance/resolver',
    toPackage: '@wafflefinance/test-utils',
    pathPattern: /^@wafflefinance\/test-utils\/src\//,
    reason: 'Same as coordinator — resolver test files reach test-utils source directly.',
  },
  {
    fromPackage: '@wafflefinance/frontend',
    toPackage: '@wafflefinance/test-utils',
    pathPattern: /^@wafflefinance\/test-utils\/src\//,
    reason: 'Frontend test setup reaches test-utils source directly (no dist).',
  },
];

// ─── File extensions to scan ─────────────────────────────────────────────────

const SCAN_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);

// Directories inside a package that are always skipped (not user source).
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.turbo', 'coverage', 'lib']);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return null; }
}

function log(msg) { process.stdout.write(msg + '\n'); }
function logErr(msg) { process.stderr.write(msg + '\n'); }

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

// ─── Export-map resolution ────────────────────────────────────────────────────

/**
 * Build a set of valid import specifiers for a package from its `exports` map.
 *
 * Returns a Set of strings like:
 *   "@wafflefinance/sdk"
 *   "@wafflefinance/sdk/types"
 *   "@wafflefinance/sdk/state-machine"
 *   ...
 *
 * When a package has no exports map, the bare package name is the only valid
 * import (consumers should not drill into sub-paths).
 */
function buildValidImports(pkgEntry) {
  const { name, pkg } = pkgEntry;
  const valid = new Set([name]); // root import is always valid

  if (!pkg.exports) return valid;

  // Walk the exports keys: "." → `name`, "./foo" → `name/foo`
  function addKey(exportKey) {
    if (exportKey === '.') {
      valid.add(name);
    } else if (exportKey.startsWith('./')) {
      valid.add(name + exportKey.slice(1)); // drop the leading "."
    }
  }

  if (typeof pkg.exports === 'string') {
    addKey('.');
  } else if (typeof pkg.exports === 'object') {
    for (const key of Object.keys(pkg.exports)) {
      addKey(key);
    }
  }

  return valid;
}

// ─── Source file scanning ─────────────────────────────────────────────────────

/**
 * Recursively collect source files under `dir`, skipping SKIP_DIRS.
 */
function collectSourceFiles(dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Extract all static import/export/require specifiers from a source file.
 * Returns an array of `{ specifier, line }` objects.
 *
 * Handles:
 *   import ... from '...'
 *   import('...')
 *   export ... from '...'
 *   require('...')
 */
function extractImports(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const imports = [];

  // Static import/export from "..."
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let m;
  while ((m = staticRe.exec(content)) !== null) {
    const lineNum = content.slice(0, m.index).split('\n').length;
    imports.push({ specifier: m[1], line: lineNum });
  }

  // Dynamic import("...")
  const dynamicRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = dynamicRe.exec(content)) !== null) {
    const lineNum = content.slice(0, m.index).split('\n').length;
    imports.push({ specifier: m[1], line: lineNum });
  }

  // require("...")
  const requireRe = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = requireRe.exec(content)) !== null) {
    const lineNum = content.slice(0, m.index).split('\n').length;
    imports.push({ specifier: m[1], line: lineNum });
  }

  return imports;
}

// ─── Allowlist check ─────────────────────────────────────────────────────────

function isAllowed(fromPkg, toPkg, specifier) {
  for (const ex of BOUNDARY_EXCEPTIONS) {
    if (ex.fromPackage !== fromPkg) continue;
    if (ex.toPackage !== toPkg) continue;
    if (ex.pathPattern instanceof RegExp) {
      if (ex.pathPattern.test(specifier)) return true;
    } else {
      if (specifier === ex.pathPattern) return true;
    }
  }
  return false;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function main() {
  log('╔══════════════════════════════════════════════════════════════╗');
  log('║  WaffleFinance — Cross-Package Import Boundary Check         ║');
  log('╚══════════════════════════════════════════════════════════════╝');
  log('');
  log('Scanning for imports that cross package boundaries through');
  log('private source paths not listed in package.json#exports.');
  log('');

  let packages;
  try {
    packages = discoverPackages();
  } catch (e) {
    logErr(`❌ Failed to discover workspace packages: ${e.message}`);
    process.exit(1);
  }

  // Build valid-import set for each workspace package.
  const validImportsMap = new Map(); // name → Set<string>
  const packageNames = new Set(packages.map(p => p.name));

  for (const pkgEntry of packages) {
    validImportsMap.set(pkgEntry.name, buildValidImports(pkgEntry));
  }

  log(`Discovered ${packages.length} packages.`);
  log('');

  const violations = [];
  const allowedCount = { count: 0 };

  for (const { dir, name: fromPkg } of packages) {
    const sourceFiles = collectSourceFiles(dir);

    for (const filePath of sourceFiles) {
      const relFile = path.relative(ROOT, filePath);
      const imports = extractImports(filePath);

      for (const { specifier, line } of imports) {
        // Only check cross-workspace imports.
        if (!specifier.startsWith('@wafflefinance/')) continue;

        // Identify the target package (longest matching name wins).
        let toPkg = null;
        for (const pkgName of packageNames) {
          if (specifier === pkgName || specifier.startsWith(pkgName + '/')) {
            if (!toPkg || pkgName.length > toPkg.length) {
              toPkg = pkgName;
            }
          }
        }
        if (!toPkg) continue; // unknown @wafflefinance/ package — not our concern
        if (toPkg === fromPkg) continue; // self-import

        const validImports = validImportsMap.get(toPkg);
        if (!validImports) continue;

        // Check if the specifier is in the declared exports.
        if (validImports.has(specifier)) continue; // ✅ public path

        // Check allowlist.
        if (isAllowed(fromPkg, toPkg, specifier)) {
          allowedCount.count++;
          continue;
        }

        // Violation: cross-package import through a private path.
        violations.push({ fromPkg, toPkg, specifier, file: relFile, line });
      }
    }
  }

  // ── Report ──────────────────────────────────────────────────────────────────

  if (allowedCount.count > 0) {
    log(`  ℹ  ${allowedCount.count} allowlisted exception(s) found (see BOUNDARY_EXCEPTIONS in this script).`);
    log('');
  }

  if (violations.length === 0) {
    log('══════════════════════════════════════════════════════════════');
    log('✅  No undeclared cross-package source imports found.');
    log('   All workspace imports use declared public subpaths.');
    process.exit(0);
  }

  logErr('══════════════════════════════════════════════════════════════');
  logErr(`❌  ${violations.length} undeclared cross-package import(s) detected:`);
  logErr('');

  for (const v of violations) {
    logErr(`  ${v.file}:${v.line}`);
    logErr(`    from: ${v.fromPkg}`);
    logErr(`    imports: "${v.specifier}"`);
    logErr(`    into: ${v.toPkg} (not in its exports map)`);
    logErr('');
  }

  logErr('HOW TO FIX:');
  logErr('  Option A — Expose the path publicly:');
  logErr('    Add the subpath to the target package\'s "exports" field in package.json.');
  logErr('    Then consumers can import it as a supported public API.');
  logErr('');
  logErr('  Option B — Add an intentional exception:');
  logErr('    If this import is in test/tooling code and intentionally reaches a');
  logErr('    private path, add an entry to BOUNDARY_EXCEPTIONS in this script');
  logErr('    with a clear reason.');
  logErr('');
  logErr('  Option C — Refactor to use the public API:');
  logErr('    If the target package already exports the functionality you need via');
  logErr('    a different subpath, update the import specifier to use that path.');
  logErr('══════════════════════════════════════════════════════════════');
  process.exit(1);
}

main();
