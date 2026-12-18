/**
 * validate-release-checks.mjs — release-check manifest gate.
 *
 * scripts/release-checks.json is the single source of truth for local release
 * gates. This script verifies that every check it lists still resolves to a
 * script that exists (root package.json or the named workspace package), and
 * prints a runbook of the exact commands a release verification must run.
 *
 * It performs NO builds and NO tests itself — it validates the manifest and
 * prints the gate list. Run the printed commands (or
 * scripts/verify-release-locally.{sh,ps1}) for the full verification.
 *
 * `pnpm validate:commands` cross-checks this manifest from the other side, so
 * neither the manifest nor the command contract can drift silently.
 */

import fs from 'node:fs';
import path from 'node:path';

const MANIFEST_PATH = path.resolve('scripts', 'release-checks.json');
const ROOT_PKG_PATH = path.resolve('package.json');

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function workspacePackageDirs(rootPkg) {
  const dirs = [];
  for (const pattern of rootPkg.workspaces || []) {
    if (pattern.endsWith('/*')) {
      const parent = pattern.slice(0, -2);
      if (!fs.existsSync(parent)) continue;
      for (const sub of fs.readdirSync(parent)) {
        const full = path.join(parent, sub);
        if (fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'package.json'))) {
          dirs.push(full);
        }
      }
    } else if (fs.existsSync(path.join(pattern, 'package.json'))) {
      dirs.push(pattern);
    }
  }
  return dirs;
}

function main() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(`❌ missing ${MANIFEST_PATH}`);
    process.exit(1);
  }

  const manifest = loadJson(MANIFEST_PATH);
  const rootPkg = loadJson(ROOT_PKG_PATH);
  const rootScripts = rootPkg.scripts || {};

  const pkgsByName = new Map();
  for (const dir of workspacePackageDirs(rootPkg)) {
    const pkg = loadJson(path.join(dir, 'package.json'));
    if (pkg.name) pkgsByName.set(pkg.name, pkg);
  }

  const errors = [];
  const checks = manifest.checks || [];

  if (checks.length === 0) {
    errors.push('release-checks.json lists no checks; a release must have at least one gate.');
  }

  console.log(`Validating ${checks.length} release check(s) from scripts/release-checks.json...\n`);

  for (const check of checks) {
    if (!check.id) {
      errors.push('a check is missing its "id" field.');
      continue;
    }
    if (!check.command) {
      errors.push(`check "${check.id}" has no command.`);
      continue;
    }

    // Split on the FIRST colon only: script names may themselves contain
    // colons (e.g. "validate:static"), so "package:validate:static" parses
    // as scope "package" and script "validate:static".
    const sep = check.command.indexOf(':');
    const scope = sep === -1 ? check.command : check.command.slice(0, sep);
    const script = sep === -1 ? '' : check.command.slice(sep + 1);

    if (scope === 'root') {
      if (!rootScripts[script]) {
        errors.push(`check "${check.id}" references root script "${script}", which does not exist.`);
      } else {
        console.log(`  ✅ ${check.id} → pnpm ${script}`);
      }
    } else if (scope === 'package') {
      const pkg = pkgsByName.get(check.package);
      if (!pkg) {
        errors.push(`check "${check.id}" references unknown package "${check.package}".`);
      } else if (!(pkg.scripts || {})[script]) {
        errors.push(
          `check "${check.id}" references "${check.package}" script "${script}", which does not exist.`
        );
      } else {
        console.log(`  ✅ ${check.id} → pnpm --filter ${check.package} ${script}`);
      }
    } else {
      errors.push(
        `check "${check.id}" has unrecognized command scope "${scope}" (expected "root" or "package").`
      );
    }
  }

  if (errors.length > 0) {
    console.error('\n❌ Release-check manifest validation failed:\n');
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  console.log(
    '\n✅ Every release check resolves to an existing command. Run the listed gates ' +
      '(or scripts/verify-release-locally.sh / .ps1) before publishing a release.'
  );
}

main();
