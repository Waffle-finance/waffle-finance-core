import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateSdkReleaseNotes,
  splitSdkChanges,
} from '../check-sdk-release-notes.mjs';
import { checkFile } from '../check-release-notes.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VALID_NOTE = [
  '# Release Notes: v1.0.1',
  '',
  '> **Release date:** 2026-12-17',
  '> **Release type:** patch',
  '> **Release engineer:** someone',
  '',
  '## Risk summary',
  '',
  '**Overall risk level:** MEDIUM',
  '',
  '### 6. SDK changes (@wafflefinance/sdk)',
  '',
  '| Change | Export path | Stability tier | Change class |',
  '|---|---|---|---|',
  '| Retry exhaustion now throws typed network error | @wafflefinance/sdk/coordinator | stable | behavior-changing |',
  '',
  '**Migration guidance** (required for behavior-changing and breaking rows):',
  '',
  '- Catch CoordinatorNetworkError, inspect .retryable, decide re-subscribe vs degraded UI.',
  '',
  '**Runtime compatibility** (required whenever this section is not None):',
  '',
  '- Node >= 22, ESM-only, viem ^2.21, no subpath entry-cost change.',
  '',
].join('\n');

test('splitSdkChanges separates markdown-only SDK edits from consumer-relevant ones', () => {
  const { all, behaviorRelevant } = splitSdkChanges([
    'packages/sdk/src/coordinator/client.ts',
    'packages/sdk/README.md',
    'packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md',
    'coordinator/src/index.ts',
    'e2e/sim.ts',
  ]);
  assert.deepEqual(all, [
    'packages/sdk/src/coordinator/client.ts',
    'packages/sdk/README.md',
    'packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md',
  ]);
  assert.deepEqual(behaviorRelevant, ['packages/sdk/src/coordinator/client.ts']);
});

test('gate passes when no SDK source changed', () => {
  const result = evaluateSdkReleaseNotes({
    changedFiles: ['coordinator/src/index.ts', 'docs/OPERATIONS.md'],
    notesContent: null,
  });
  assert.equal(result.ok, true);
  assert.equal(result.sdkChanged, false);
});

test('gate passes for documentation-only SDK changes', () => {
  const result = evaluateSdkReleaseNotes({
    changedFiles: ['packages/sdk/RELEASE_NOTE_ENTRY_TEMPLATE.md'],
    notesContent: null,
  });
  assert.equal(result.ok, true);
  assert.equal(result.sdkChanged, true);
  assert.match(result.summary, /documentation-only/);
});

test('gate fails when SDK source changed but no pending release note exists', () => {
  const result = evaluateSdkReleaseNotes({
    changedFiles: ['packages/sdk/src/secrets/index.ts'],
    notesContent: null,
    notesPath: 'releases/v1.0.1.md',
  });
  assert.equal(result.ok, false);
  assert.equal(result.sdkChanged, true);
  assert.ok(result.errors.some((e) => e.includes('No pending release note found')));
  assert.ok(result.errors.some((e) => e.includes('packages/sdk/src/secrets/index.ts')));
});

test('gate fails when the SDK section is marked None despite SDK source changes', () => {
  const noneSection = [
    '### 6. SDK changes (@wafflefinance/sdk)',
    '',
    'None',
    '',
  ].join('\n');
  const result = evaluateSdkReleaseNotes({
    changedFiles: ['packages/sdk/src/secrets/index.ts'],
    notesContent: VALID_NOTE.replace(
      /### 6\. SDK changes[\s\S]*/,
      noneSection
    ),
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('"None"')));
});

test('gate fails when rows lack taxonomy class or required subsections', () => {
  const missingClass = VALID_NOTE.replace('| behavior-changing |', '| |');
  const noClass = evaluateSdkReleaseNotes({
    changedFiles: ['packages/sdk/src/secrets/index.ts'],
    notesContent: missingClass,
  });
  assert.equal(noClass.ok, false);
  assert.ok(noClass.errors.some((e) => e.includes('change class')));

  const missingGuidance = VALID_NOTE.replace(
    '**Migration guidance**',
    '**Something else**'
  );
  const noGuidance = evaluateSdkReleaseNotes({
    changedFiles: ['packages/sdk/src/secrets/index.ts'],
    notesContent: missingGuidance,
  });
  assert.equal(noGuidance.ok, false);
  assert.ok(noGuidance.errors.some((e) => e.includes('Migration guidance')));

  const missingRuntime = VALID_NOTE.replace(
    '**Runtime compatibility**',
    '**Not present**'
  );
  const noRuntime = evaluateSdkReleaseNotes({
    changedFiles: ['packages/sdk/src/secrets/index.ts'],
    notesContent: missingRuntime,
  });
  assert.equal(noRuntime.ok, false);
  assert.ok(noRuntime.errors.some((e) => e.includes('Runtime compatibility')));
});

test('gate passes for a compliant taxonomy-classified note', () => {
  const result = evaluateSdkReleaseNotes({
    changedFiles: ['packages/sdk/src/coordinator/client.ts'],
    notesContent: VALID_NOTE,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});

test('full structural checker accepts the compliant SDK section (P2/P3/P4)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-notes-'));
  const file = path.join(dir, 'v1.0.1.md');
  fs.writeFileSync(file, VALID_NOTE);
  try {
    const { errors } = checkFile(file);
    const sdkRuleErrors = errors.filter(
      (e) => e.includes('[P2]') || e.includes('[P3]') || e.includes('[P4]')
    );
    assert.deepEqual(sdkRuleErrors, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('full structural checker flags a taxonomy-less SDK row (P3)', () => {
  const bad = VALID_NOTE.replace('| behavior-changing |', '| yes |');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-notes-'));
  const file = path.join(dir, 'v1.0.2.md');
  fs.writeFileSync(file, bad);
  try {
    const { errors } = checkFile(file);
    assert.ok(errors.some((e) => e.includes('[P3]')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('full structural checker flags a missing runtime-compatibility subsection (P4)', () => {
  const bad = VALID_NOTE.replace(
    /\*\*Runtime compatibility\*\*[\s\S]*$/,
    ''
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-notes-'));
  const file = path.join(dir, 'v1.0.3.md');
  fs.writeFileSync(file, bad);
  try {
    const { errors } = checkFile(file);
    assert.ok(errors.some((e) => e.includes('[P4]') && e.includes('Runtime compatibility')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
