#!/usr/bin/env node
/**
 * scripts/check-sdk-release-notes.mjs
 *
 * SDK release-notes gate.
 *
 * SDK consumers need to distinguish additive types from behavioral changes
 * that alter retries, error handling, or transaction preparation. Version
 * numbers alone do not communicate migration impact, so a release that
 * touches the SDK cannot omit the §6 "SDK changes" summary in its release
 * notes. This script makes that requirement mechanical:
 *
 *   1. Determine the release changeset — the files changed since a base
 *      reference (default: the most recent reachable release tag).
 *   2. Keep the entries under `packages/sdk/`, excluding markdown-only
 *      changes (README, templates, examples prose) because they cannot
 *      alter consumer behavior at runtime.
 *   3. If any SDK source/export/dependency/build file changed, require a
 *      pending release note (`releases/vX.Y.Z.md`) whose §6 SDK changes
 *      section is present, not "None", and compliant with the taxonomy
 *      rules: classified rows (additive / behavior-changing / breaking /
 *      internal), migration guidance, and runtime compatibility.
 *
 * Exit codes:
 *   0  No SDK source changes in the changeset, or every SDK change is
 *      covered by a compliant release-note §6 section.
 *   1  SDK source changes exist but the pending release note is missing,
 *      omits §6, marks it "None", or violates the taxonomy rules. The error
 *      output names the offending files and the exact remediation.
 *
 * Usage:
 *   node scripts/check-sdk-release-notes.mjs                    # auto base ref
 *   node scripts/check-sdk-release-notes.mjs --since v1.0.0
 *   node scripts/check-sdk-release-notes.mjs --version v1.0.1    # pending note
 *   node scripts/check-sdk-release-notes.mjs --notes releases/v1.0.1.md
 *
 * Wired into release preparation by scripts/prepare-release.mjs and exposed
 * as `pnpm validate:sdk-release-notes`. The structural rules reused below
 * come from scripts/check-release-notes.mjs so both checks stay identical.
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import {
  checkFile,
  extractSection,
  isSectionNone,
  parseTableRows,
  SDK_CHANGE_CLASSES,
} from './check-release-notes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const argValue = (flag) => {
  const idx = args.indexOf(flag);
  return idx !== -1 ? args[idx + 1] : undefined;
};

const sinceArg = argValue('--since');
const versionArg = argValue('--version');
const notesArg = argValue('--notes');

// ── Pure evaluation (exported for unit tests) ────────────────────────────────

/** SDK paths whose changes cannot alter consumer runtime behavior. */
const SDK_DOC_ONLY_RE = /^packages\/sdk\/.*\.md$/i;

export function splitSdkChanges(changedFiles) {
  const all = (changedFiles ?? []).filter((f) => f.startsWith('packages/sdk/'));
  const behaviorRelevant = all.filter((f) => !SDK_DOC_ONLY_RE.test(f));
  return { all, behaviorRelevant };
}

/**
 * Evaluate SDK release-note compliance for a changeset + note content.
 * Returns { ok, sdkChanged, errors } — pure, no IO.
 */
export function evaluateSdkReleaseNotes({ changedFiles = [], notesContent = null, notesPath = 'releases/vX.Y.Z.md' }) {
  const errors = [];
  const { all, behaviorRelevant } = splitSdkChanges(changedFiles);

  if (behaviorRelevant.length === 0) {
    return {
      ok: true,
      sdkChanged: all.length > 0,
      errors,
      summary: all.length > 0
        ? `packages/sdk changes are documentation-only (${all.join(', ')}); no consumer-impact section required.`
        : 'No packages/sdk changes in the release changeset; no SDK release-note section required.',
    };
  }

  if (notesContent === null) {
    errors.push(
      `No pending release note found. SDK source changed in this release:\n` +
      behaviorRelevant.map((f) => `  - ${f}`).join('\n') +
      `\nCreate ${notesPath} from .github/RELEASE_NOTES_TEMPLATE.md and fill ` +
      `§6 "SDK changes" (taxonomy, migration guidance, runtime compatibility).`
    );
    return { ok: false, sdkChanged: true, errors };
  }

  const sdkBody = extractSection(notesContent, /^###\s+6\.\s+SDK changes/m);
  if (sdkBody === null) {
    errors.push('Release note has no "### 6. SDK changes" section. Copy the section from .github/RELEASE_NOTES_TEMPLATE.md.');
  } else if (isSectionNone(sdkBody)) {
    errors.push(
      'Release note marks §6 SDK changes as "None", but the release changeset ' +
      `modifies SDK source: ${behaviorRelevant.join(', ')}. Replace "None" with ` +
      'classified rows (additive / behavior-changing / breaking / internal).'
    );
  } else {
    const rows = parseTableRows(sdkBody).slice(1);
    if (rows.length === 0) {
      errors.push('§6 SDK changes is present but contains no table rows. Add one row per SDK change.');
    }
    for (const row of rows) {
      const exportCell = row[1];
      if (exportCell === undefined || /^\s*<!--/.test(exportCell) || exportCell.trim() === '') {
        errors.push(`SDK changes row "${row[0] ?? ''}" is missing its export path cell.`);
      }
      const classCell = row[3];
      if (classCell === undefined || !SDK_CHANGE_CLASSES.includes(classCell.toLowerCase())) {
        errors.push(
          `SDK changes row "${row[0] ?? ''}" must carry a change class of ` +
          `${SDK_CHANGE_CLASSES.join(' / ')} (got "${classCell ?? 'none'}).`
        );
      }
    }
    for (const label of ['Migration guidance', 'Runtime compatibility']) {
      if (!sdkBody.includes(`**${label}**`)) {
        errors.push(`§6 SDK changes must include a filled "**${label}**" subsection (docs/RELEASE_NOTES_PROCESS.md §6).`);
      }
    }
  }

  return { ok: errors.length === 0, sdkChanged: true, errors };
}

// ── Git helpers ───────────────────────────────────────────────────────────────

function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  } catch {
    return null;
  }
}

function resolveBaseRef() {
  if (sinceArg) return sinceArg;
  const tag = git(['describe', '--tags', '--abbrev=0', 'HEAD']);
  return tag ? tag.trim() : null;
}

function changedFilesSince(baseRef) {
  let out = git(['diff', '--name-only', `${baseRef}...HEAD`]);
  if (out === null) {
    out = git(['diff', '--name-only', baseRef, 'HEAD']);
  }
  if (out === null) return null;
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

// ── Main ──────────────────────────────────────────────────────────────────────

function findPendingNote() {
  const candidates = [];
  if (notesArg) candidates.push(notesArg);
  if (versionArg) candidates.push(`releases/${versionArg.startsWith('v') ? versionArg : `v${versionArg}`}.md`);
  const releasesDir = path.join(ROOT, 'releases');
  if (fs.existsSync(releasesDir)) {
    const newest = fs
      .readdirSync(releasesDir)
      .filter((f) => /^v\d+\.\d+\.\d+.*\.md$/.test(f))
      .sort()
      .pop();
    if (newest) candidates.push(path.join('releases', newest));
  }

  for (const rel of candidates) {
    const full = path.resolve(ROOT, rel);
    if (fs.existsSync(full)) return { rel, full, content: fs.readFileSync(full, 'utf8') };
  }
  return { rel: candidates[0] ?? 'releases/vX.Y.Z.md', full: null, content: null };
}

function main() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  WaffleFinance — SDK Release-Notes Gate                     ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log('');

  const baseRef = resolveBaseRef();
  if (!baseRef) {
    console.error('❌ No base reference available (pass --since <ref> or create a release tag).');
    process.exit(1);
  }
  console.log(`Changeset base: ${baseRef}`);

  const changed = changedFilesSince(baseRef);
  if (changed === null) {
    console.error(`❌ Unable to compute the changeset since ${baseRef} (git failed).`);
    process.exit(1);
  }

  const { all, behaviorRelevant } = splitSdkChanges(changed);
  console.log(`packages/sdk files changed: ${all.length} (${behaviorRelevant.length} consumer-relevant)`);

  const note = findPendingNote();
  const result = evaluateSdkReleaseNotes({
    changedFiles: changed,
    notesContent: note.content,
    notesPath: note.rel,
  });

  // Cross-check the whole pending note with the full structural checker so
  // SDK-section violations use the same rule ids (P2/P3/P4) as everywhere else.
  if (note.full && result.sdkChanged) {
    const { errors: structural } = checkFile(note.full);
    const sdkRelevant = structural.filter((e) => e.includes('[P2]') || e.includes('[P3]') || e.includes('[P4]'));
    for (const e of sdkRelevant) result.errors.push(e.trim());
    result.ok = result.errors.length === 0;
  }

  if (result.ok) {
    console.log(`✅ ${result.summary}`);
    process.exit(0);
  }

  console.error(`❌ SDK changes are not covered by ${note.rel}:`);
  for (const e of result.errors) console.error(`  - ${e}`);
  console.error('');
  console.error('Remediation: create/fill releases/vX.Y.Z.md §6 "SDK changes" using');
  console.error('packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md, then re-run:');
  console.error('  pnpm validate:sdk-release-notes');
  process.exit(1);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main();
}
