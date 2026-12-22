#!/usr/bin/env node
/**
 * scripts/release-graph-report.mjs
 *
 * Release-time package compatibility report for the waffle-finance-core
 * monorepo.
 *
 * Generates a deterministic, human-readable report of:
 *   1. Package versions for every workspace member.
 *   2. Internal dependency ranges between workspace packages and whether
 *      the declared range is satisfied by the current version.
 *   3. Built artifact availability for publishable packages.
 *   4. Prerelease version references that must not reach a stable publish.
 *   5. Incompatible internal version range relationships.
 *
 * The report is printed to stdout and optionally written to
 * `release-graph-report.json` (pass --write).  It never modifies any
 * package version automatically.
 *
 * Exit codes
 *   0  All checks pass (report may still contain warnings).
 *   1  At least one error — invalid internal ranges, missing artifacts, or
 *      accidental prerelease references in a release build.
 *
 * Usage
 *   node scripts/release-graph-report.mjs              # print report
 *   node scripts/release-graph-report.mjs --write      # also write JSON
 *   node scripts/release-graph-report.mjs --no-artifacts  # skip artifact check
 *   node scripts/release-graph-report.mjs --prerelease-ok # don't fail on -rc/-beta/-alpha
 *
 * Integration with release process
 *   Add to the pre-tag checklist in RELEASE_POLICY.md:
 *     node scripts/release-graph-report.mjs --write
 *   The written JSON can be linked from the GitHub release notes so reviewers
 *   have full visibility into the dependency graph at release time.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const writeOutput  = process.argv.includes('--write');
const skipArtifacts = process.argv.includes('--no-artifacts');
const prereleaseOk = process.argv.includes('--prerelease-ok');

// ── Semver helpers ────────────────────────────────────────────────────────────

/** Extract bare version digits from a range/version string. */
function stripRange(v) {
  if (!v || v.startsWith('workspace:')) return null;
  return v.replace(/^[~^>=<]+/, '').trim();
}

/** True if the string contains a prerelease tag (-, alpha, beta, rc, etc.). */
function isPrerelease(v) {
  if (!v) return false;
  const bare = stripRange(v);
  return bare ? /[-+]/.test(bare) : false;
}

/**
 * Very lightweight semver satisfaction check: does `version` fall within
 * `range`?  Handles ^, ~, >=, and bare equality.  Sufficient for internal
 * workspace ranges which never use complex intersections.
 */
function satisfies(version, range) {
  if (!version || !range) return false;
  if (range.startsWith('workspace:')) return true; // workspace protocol always satisfies

  const bare = version.replace(/^[v]/, '');
  const [maj, min, pat] = bare.split('.').map(Number);

  // ^ compat — same major, min/pat >=
  if (range.startsWith('^')) {
    const [rMaj, rMin, rPat] = stripRange(range).split('.').map(Number);
    if (maj !== rMaj) return false;
    if (min < rMin) return false;
    if (min === rMin && pat < rPat) return false;
    return true;
  }

  // ~ compat — same major+minor, pat >=
  if (range.startsWith('~')) {
    const [rMaj, rMin, rPat] = stripRange(range).split('.').map(Number);
    if (maj !== rMaj || min !== rMin) return false;
    if (pat < rPat) return false;
    return true;
  }

  // >= lower bound
  if (range.startsWith('>=')) {
    const [rMaj, rMin, rPat] = stripRange(range).split('.').map(Number);
    if (maj > rMaj) return true;
    if (maj === rMaj && min > rMin) return true;
    if (maj === rMaj && min === rMin && pat >= rPat) return true;
    return false;
  }

  // Bare equality
  return stripRange(range) === bare;
}

// ── Workspace discovery ───────────────────────────────────────────────────────

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function allDeclaredDeps(pkg) {
  return {
    ...pkg.dependencies,
    ...pkg.devDependencies,
    ...pkg.peerDependencies,
  };
}

function discoverPackages() {
  const rootPkg = readJson(path.join(ROOT, 'package.json'));
  if (!rootPkg) throw new Error('Root package.json not found');

  const patterns = rootPkg.workspaces ?? [];
  const pkgs = [];

  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const parent = path.join(ROOT, pattern.replace('/*', ''));
      if (!fs.existsSync(parent)) continue;
      for (const sub of fs.readdirSync(parent)) {
        const dir = path.join(parent, sub);
        if (!fs.statSync(dir).isDirectory()) continue;
        const pkg = readJson(path.join(dir, 'package.json'));
        if (pkg?.name) pkgs.push({ dir, pkg });
      }
    } else {
      const dir = path.join(ROOT, pattern);
      if (!fs.existsSync(dir)) continue;
      const pkg = readJson(path.join(dir, 'package.json'));
      if (pkg?.name) pkgs.push({ dir, pkg });
    }
  }

  return pkgs;
}

// ── Publishable packages ──────────────────────────────────────────────────────

/**
 * Packages that publish to npm.  Loaded from scripts/release-checks.json
 * when present; falls back to scanning for non-private packages with an
 * exports map.
 */
function getPublishablePackages(allPkgs) {
  const checksPath = path.join(__dirname, 'release-checks.json');
  if (fs.existsSync(checksPath)) {
    try {
      const checks = JSON.parse(fs.readFileSync(checksPath, 'utf8'));
      const declared = new Set((checks.artifacts?.packages ?? []).map((e) => e.name).filter(Boolean));
      if (declared.size > 0) {
        return allPkgs.filter(({ pkg }) => declared.has(pkg.name));
      }
    } catch {
      // fall through to heuristic
    }
  }
  // Heuristic: non-private + has exports map
  return allPkgs.filter(({ pkg }) => !pkg.private && pkg.exports);
}

// ── Artifact check ────────────────────────────────────────────────────────────

function checkArtifactsExist(pkgDir, pkg) {
  const missing = [];
  const toCheck = [];

  if (pkg.main) toCheck.push({ field: 'main', value: pkg.main });
  if (pkg.types) toCheck.push({ field: 'types', value: pkg.types });

  if (pkg.exports) {
    function walk(node, path) {
      if (typeof node === 'string') {
        if (node !== './package.json' && node !== 'package.json') {
          toCheck.push({ field: `exports["${path}"]`, value: node });
        }
      } else if (typeof node === 'object' && node !== null) {
        for (const [k, v] of Object.entries(node)) {
          walk(v, path ? `${path}.${k}` : k);
        }
      }
    }
    walk(pkg.exports, '');
  }

  for (const { field, value } of toCheck) {
    const rel = value.startsWith('./') ? value.slice(2) : value;
    const full = path.resolve(pkgDir, rel);
    if (!fs.existsSync(full)) {
      missing.push({ field, declared: value, resolved: full });
    }
  }

  return missing;
}

// ── Build and analyse ─────────────────────────────────────────────────────────

function buildReport(allPkgs) {
  // Index by name for dependency lookups
  const byName = new Map(allPkgs.map(({ pkg, dir }) => [pkg.name, { pkg, dir }]));

  const packageRows = [];
  const internalEdges = [];
  const errors = [];
  const warnings = [];

  for (const { pkg, dir } of allPkgs) {
    const prereReleasePkg = isPrerelease(pkg.version);
    if (prereReleasePkg && !prereleaseOk) {
      errors.push(
        `[PRERELEASE] ${pkg.name}@${pkg.version} — ` +
        `prerelease version must not be published as a stable release. ` +
        `Bump to a stable version or pass --prerelease-ok to suppress.`
      );
    }

    // Artifact check
    let artifacts = { checked: false, missing: [] };
    if (!skipArtifacts && !pkg.private && pkg.exports) {
      const missing = checkArtifactsExist(dir, pkg);
      artifacts = { checked: true, missing };
      if (missing.length > 0) {
        for (const m of missing) {
          errors.push(
            `[MISSING ARTIFACT] ${pkg.name}: export ${m.field} ` +
            `declares "${m.declared}" but resolved path does not exist: ${m.resolved}`
          );
        }
      }
    }

    packageRows.push({
      name: pkg.name,
      version: pkg.version ?? null,
      private: pkg.private ?? false,
      prerelease: isPrerelease(pkg.version),
      artifacts,
    });

    // Internal dependency edges
    const deps = allDeclaredDeps(pkg);
    for (const [dep, range] of Object.entries(deps)) {
      if (!byName.has(dep)) continue; // external dep — not our concern here

      const target = byName.get(dep);
      const targetVersion = target.pkg.version ?? null;
      const isSatisfied = targetVersion ? satisfies(targetVersion, range) : null;
      const isWorkspaceRange = typeof range === 'string' && range.startsWith('workspace:');

      const edge = {
        from: pkg.name,
        to: dep,
        declaredRange: range,
        resolvedVersion: targetVersion,
        satisfied: isSatisfied,
        workspaceProtocol: isWorkspaceRange,
      };

      internalEdges.push(edge);

      if (isSatisfied === false && !isWorkspaceRange) {
        errors.push(
          `[INCOMPATIBLE RANGE] ${pkg.name} → ${dep}: ` +
          `declares "${range}" but current version is ${targetVersion}. ` +
          `The declared range does not satisfy the installed version.`
        );
      }

      // Warn if a non-private consumer of a private package uses a non-workspace range
      if (!target.pkg.private && isPrerelease(range) && !prereleaseOk) {
        warnings.push(
          `[PRERELEASE RANGE] ${pkg.name} → ${dep}@"${range}" — ` +
          `internal dependency range references a prerelease. ` +
          `Use a stable range or workspace: protocol.`
        );
      }
    }
  }

  // Sort for determinism
  packageRows.sort((a, b) => a.name.localeCompare(b.name));
  internalEdges.sort((a, b) =>
    a.from.localeCompare(b.from) || a.to.localeCompare(b.to)
  );

  return {
    generatedAt: new Date().toISOString(),
    commit: tryExec('git', ['rev-parse', '--short', 'HEAD']) ?? 'unknown',
    packages: packageRows,
    internalDependencies: internalEdges,
    errors,
    warnings,
  };
}

function tryExec(cmd, args) {
  try {
    return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function renderReport(report) {
  const lines = [];

  lines.push('╔══════════════════════════════════════════════════════════════╗');
  lines.push('║  WaffleFinance — Release Compatibility Graph Report          ║');
  lines.push('╚══════════════════════════════════════════════════════════════╝');
  lines.push('');
  lines.push(`  Generated:  ${report.generatedAt}`);
  lines.push(`  Commit:     ${report.commit}`);
  lines.push('');

  // Package versions table
  lines.push('── Package Versions ──────────────────────────────────────────');
  const col = Math.max(...report.packages.map((p) => p.name.length)) + 2;
  for (const p of report.packages) {
    const name   = p.name.padEnd(col);
    const ver    = (p.version ?? '(no version)').padEnd(14);
    const priv   = p.private ? '[private]' : '[public] ';
    const pre    = p.prerelease ? ' ⚠ prerelease' : '';
    const art    = p.artifacts.checked
      ? (p.artifacts.missing.length > 0 ? ` ❌ ${p.artifacts.missing.length} missing artifact(s)` : ' ✓ artifacts')
      : '';
    lines.push(`  ${name} ${ver} ${priv}${pre}${art}`);
  }
  lines.push('');

  // Internal dependency edges
  lines.push('── Internal Dependency Ranges ────────────────────────────────');
  if (report.internalDependencies.length === 0) {
    lines.push('  (no internal workspace dependencies found)');
  } else {
    for (const e of report.internalDependencies) {
      const sat = e.workspaceProtocol
        ? '(workspace)'
        : e.satisfied === true  ? '✓'
        : e.satisfied === false ? '❌ INCOMPATIBLE'
        : '?';
      lines.push(`  ${e.from} → ${e.to}@"${e.declaredRange}" [resolved: ${e.resolvedVersion ?? '?'}] ${sat}`);
    }
  }
  lines.push('');

  // Warnings
  if (report.warnings.length > 0) {
    lines.push('── Warnings ──────────────────────────────────────────────────');
    for (const w of report.warnings) lines.push(`  ⚠️  ${w}`);
    lines.push('');
  }

  // Errors
  if (report.errors.length > 0) {
    lines.push('── Errors ────────────────────────────────────────────────────');
    for (const e of report.errors) lines.push(`  ❌  ${e}`);
    lines.push('');
  }

  // Summary
  lines.push('══════════════════════════════════════════════════════════════');
  if (report.errors.length === 0) {
    lines.push(
      `✅  Release graph is clean.` +
      (report.warnings.length > 0 ? ` (${report.warnings.length} warning(s) — see above)` : '')
    );
  } else {
    lines.push(
      `❌  ${report.errors.length} error(s), ${report.warnings.length} warning(s). ` +
      `Fix before tagging a release.`
    );
  }

  return lines.join('\n');
}

// ── Main ──────────────────────────────────────────────────────────────────────

function main() {
  let allPkgs;
  try {
    allPkgs = discoverPackages();
  } catch (err) {
    console.error(`❌  Failed to discover workspace packages: ${err.message}`);
    process.exit(1);
  }

  const report = buildReport(allPkgs);
  const text = renderReport(report);

  console.log(text);

  if (writeOutput) {
    const outPath = path.join(ROOT, 'release-graph-report.json');
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`\n📝  Written to: ${path.relative(ROOT, outPath)}`);
  }

  process.exit(report.errors.length > 0 ? 1 : 0);
}

main();
