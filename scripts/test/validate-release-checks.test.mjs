import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resolveCheckCommand,
  validateManifest,
} from '../validate-release-checks.mjs';

const ctx = {
  rootScripts: {
    'validate:manifests': 'node scripts/validate-workspace.mjs',
    'validate:release-notes': 'node scripts/check-release-notes.mjs --all',
    'test:recovery': 'pnpm --filter @wafflefinance/e2e test:recovery',
  },
  pkgScriptsByName: new Map([
    ['@wafflefinance/sdk', { build: 'tsc', test: 'vitest run' }],
  ]),
};

test('root checks resolve including colon-bearing script names', () => {
  assert.deepEqual(
    resolveCheckCommand({ id: 'notes', command: 'root:validate:release-notes' }, ctx),
    []
  );
  assert.deepEqual(resolveCheckCommand({ id: 'manifests', command: 'root:validate:manifests' }, ctx), []);
});

test('root checks referencing missing scripts are reported', () => {
  const errors = resolveCheckCommand({ id: 'ghost', command: 'root:validate:ghost' }, ctx);
  assert.ok(errors.some((e) => e.includes('root script "validate:ghost"')));
});

test('package checks resolve script existence per workspace package', () => {
  assert.deepEqual(
    resolveCheckCommand({ id: 'sdk-build', command: 'package:@wafflefinance/sdk:build', package: '@wafflefinance/sdk' }, ctx),
    []
  );
  const missing = resolveCheckCommand(
    { id: 'sdk-analyze', command: 'package:@wafflefinance/sdk:analyze', package: '@wafflefinance/sdk' },
    ctx
  );
  assert.ok(missing.some((e) => e.includes('script "analyze"')));
  const unknownPkg = resolveCheckCommand(
    { id: 'unknown', command: 'package:@wafflefinance/nope:test', package: '@wafflefinance/nope' },
    ctx
  );
  assert.ok(unknownPkg.some((e) => e.includes('unknown package "@wafflefinance/nope"')));
});

test('malformed and unknown command scopes are reported', () => {
  assert.ok(resolveCheckCommand({ id: 'noscript' }, ctx).some((e) => e.includes('no command')));
  assert.ok(
    resolveCheckCommand({ id: 'badscope', command: 'weird:thing' }, ctx).some((e) => e.includes('unrecognized command scope'))
  );
  assert.ok(
    resolveCheckCommand({ id: 'emptypkg', command: 'package:only' }, ctx).some((e) => e.includes('package:<name>:<script>'))
  );
});

test('conditional checks must declare an explicit skip reason', () => {
  const errors = validateManifest(
    {
      checks: [{ id: 'c1', command: 'root:validate:manifests', conditional: true, skipReason: '' }],
      artifacts: { packages: [{ name: '@wafflefinance/sdk', path: 'packages/sdk' }] },
      ci: [],
    },
    ctx
  );
  assert.ok(errors.some((e) => e.includes('non-empty skipReason')));
});

test('manifest requires artifacts entries with a path', () => {
  const errors = validateManifest(
    {
      checks: [{ id: 'c1', command: 'root:validate:manifests' }],
      artifacts: { packages: [{ name: 'broken' }] },
      ci: [],
    },
    ctx
  );
  assert.ok(errors.some((e) => e.includes('missing a "path"')));
});

test('manifest rejects ci entries whose workflow is absent or stopped invoking the gate', () => {
  const absent = validateManifest(
    {
      checks: [{ id: 'c1', command: 'root:validate:manifests' }],
      artifacts: { packages: [{ name: '@wafflefinance/sdk', path: 'packages/sdk' }] },
      ci: [{ workflow: '.github/workflows/does-not-exist.yml', requires: 'pnpm validate', gate: 'validators' }],
    },
    ctx
  );
  assert.ok(absent.some((e) => e.includes('.github/workflows/does-not-exist.yml')));

  const unwired = validateManifest(
    {
      checks: [{ id: 'c1', command: 'root:validate:manifests' }],
      artifacts: { packages: [{ name: '@wafflefinance/sdk', path: 'packages/sdk' }] },
      ci: [{ workflow: '.github/workflows/validate.yml', requires: 'pnpm totally-different-gate', gate: 'validators' }],
    },
    ctx
  );
  assert.ok(unwired.some((e) => e.includes('no longer invokes "pnpm totally-different-gate"')));
});

test('empty check lists and missing artifacts sections fail', () => {
  const errors = validateManifest({}, ctx);
  assert.ok(errors.some((e) => e.includes('no checks[] entries')));
  assert.ok(errors.some((e) => e.includes('artifacts section must list at least one publishable package')));
});
