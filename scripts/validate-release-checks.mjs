#!/usr/bin/env node
/**
 * scripts/validate-release-checks.mjs
 *
 * Release-check manifest validator.
 *
 * scripts/release-checks.json is the single source of truth for release
 * gates. This script keeps it honest in three ways:
 *
 *   1. Every check command resolves: `root:<script>` scripts exist in the
 *      root package.json; `package:<name>:<script>` entries name a workspace
 *      package that defines that script. This is the same resolution rule
 *      scripts/validate-commands.mjs applies (rule 6), centralized here so
 *      the manifest cannot reference a phantom gate.
 *   2. Every CI entry stays wired: the listed workflow file exists and still
 *      contains the required invocation string. If a workflow stops invoking
 *      a required local gate (or the workflow is deleted), this check fails —
 *      the manifest is the contract, not a wish list.
 *   3. Conditional checks are explicit: any check with `conditional: true`
 *      must carry a non-empty `skipReason` naming why it may be skipped, so
 *      skipped gates are reported rather than silently absent.
 *
 * Exit codes:
 *   0  Manifest is valid and every referenced gate resolves.
 *   1  At least one violation (listed with remediation).
 *
 * Usage:
 *   node scripts/validate-release-checks.mjs        # from the repo root
 *   pnpm validate:release-checks
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(__dirname, 'release-checks.json');

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function getWorkspaceDirs(rootPkg) {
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

// Exported for unit testing: pure command-resolution over preloaded manifests.
export function resolveCheckCommand(check, { rootScripts, pkgScriptsByName }) {
  const errors = [];

  if (!check.command || typeof check.command !== 'string') {
    errors.push(`check "${check.id}" has no command.`);
    return errors;
  }

  const parts = check.command.split(':');
  const scope = parts[0];

  if (scope === 'root') {
    const script = parts.slice(1).join(':');
    if (!script) {
      errors.push(`check "${check.id}": root command has no script name.`);
    } else if (!rootScripts[script]) {
      errors.push(`check "${check.id}" references root script "${script}", which does not exist.`);
    }
    return errors;
  }

  if (scope === 'package') {
    const script = parts.slice(2).join(':');
    const pkgName = parts[1] ?? check.package;
    if (!pkgName || !script) {
      errors.push(`check "${check.id}": package command must be package:<name>:<script>.`);
      return errors;
    }
    const scripts = pkgScriptsByName.get(pkgName);
    if (!scripts) {
      errors.push(`check "${check.id}" references unknown package "${pkgName}".`);
    } else if (!scripts[script]) {
      errors.push(`check "${check.id}" references "${pkgName}" script "${script}", which does not exist.`);
    }
    return errors;
  }

  errors.push(`check "${check.id}" has unrecognized command scope "${scope}" (expected "root" or "package").`);
  return errors;
}

export function validateManifest(manifest, ctx) {
  const errors = [];
  const checks = manifest.checks ?? [];
  if (!Array.isArray(checks) || checks.length === 0) {
    errors.push('manifest has no checks[] entries — a release gate list cannot be empty.');
  }
  for (const check of checks) {
    errors.push(...resolveCheckCommand(check ?? {}, ctx));
    if (check && check.conditional === true && !(typeof check.skipReason === 'string' && check.skipReason.trim())) {
      errors.push(`conditional check "${check.id}" must carry a non-empty skipReason explaining when it is skipped.`);
    }
  }
  const artifacts = manifest.artifacts;
  if (!artifacts || !Array.isArray(artifacts.packages) || artifacts.packages.length === 0) {
    errors.push('manifest artifacts section must list at least one publishable package (artifacts.packages).');
  } else {
    for (const entry of artifacts.packages) {
      if (!entry || typeof entry.path !== 'string' || entry.path.length === 0) {
        errors.push(`manifest artifacts entry is missing a "path": ${JSON.stringify(entry)}`);
      }
    }
  }
  for (const ci of manifest.ci ?? []) {
    const workflowPath = path.join(ROOT, ci.workflow);
    if (!fs.existsSync(workflowPath)) {
      errors.push(`manifest ci entry references workflow "${ci.workflow}", which does not exist.`);
      continue;
    }
    const content = fs.readFileSync(workflowPath, 'utf8');
    if (!content.includes(ci.requires)) {
      errors.push(
        `workflow "${ci.workflow}" no longer invokes "${ci.requires}" — the ${ci.gate ?? 'required gate'} would silently stop running.`
      );
    }
  }
  return errors;
}

function main() {
  console.log('Validating release-check manifest (scripts/release-checks.json)...');

  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(`❌ missing ${path.relative(ROOT, MANIFEST_PATH)} — it is the single source of truth for release gates.`);
    process.exit(1);
  }

  let manifest;
  try {
    manifest = loadJson(MANIFEST_PATH);
  } catch (err) {
    console.error(`❌ ${path.relative(ROOT, MANIFEST_PATH)} is not valid JSON: ${err.message}`);
    process.exit(1);
  }

  const rootPkg = loadJson(path.join(ROOT, 'package.json'));
  const pkgScriptsByName = new Map();
  for (const dir of getWorkspaceDirs(rootPkg)) {
    const pkg = loadJson(path.join(dir, 'package.json'));
    if (pkg.name) pkgScriptsByName.set(pkg.name, pkg.scripts ?? {});
  }

  const errors = validateManifest(manifest, {
    rootScripts: rootPkg.scripts ?? {},
    pkgScriptsByName,
  });

  if (errors.length > 0) {
    console.error('\n❌ Release-check manifest validation failed:\n');
    for (const err of errors) console.error(`  - ${err}`);
    console.error('\nFix scripts/release-checks.json (and the referenced scripts/workflows) and re-run pnpm validate:release-checks.');
    process.exit(1);
  }

  console.log(`✅ ${manifest.checks.length} release checks resolve; CI gates stay wired per the ci[] entries.`);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main();
}
