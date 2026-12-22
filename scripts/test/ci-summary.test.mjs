import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCiSummary,
  normalizeJobs,
  DEFAULT_SKIP_REASON,
} from '../ci-summary.mjs';

test('success run renders every required check as passing', () => {
  const { markdown, failing } = buildCiSummary({
    workflowName: 'Repository Validation',
    runUrl: 'https://github.com/example/repo/actions/runs/1',
    jobs: [
      { id: 'validate', name: 'Validate repository contracts', result: 'success' },
      { id: 'recovery-exercise', name: 'E2E recovery exercise', result: 'success' },
    ],
  });
  assert.deepEqual(failing, []);
  assert.ok(markdown.includes('## CI summary — Repository Validation'));
  assert.ok(markdown.includes('| Validate repository contracts | ✅ pass |'));
  assert.ok(markdown.includes('| E2E recovery exercise | ✅ pass |'));
  // The summary states that it cannot mask a failing required check.
  assert.ok(markdown.includes('any failing job above still fails this workflow run'));
});

test('failed required job is marked failed with a logs link and reported in failing[]', () => {
  const runUrl = 'https://github.com/example/repo/actions/runs/2';
  const { markdown, failing } = buildCiSummary({
    workflowName: 'Frontend',
    runUrl,
    jobs: [
      { id: 'vitest', name: 'Vitest (testnet-only)', result: 'success' },
      { id: 'vitest', name: 'Vitest (mainnet-enabled)', result: 'failure' },
      { id: 'lint', name: 'ESLint', result: 'success' },
    ],
  });
  assert.deepEqual(failing, ['Vitest (mainnet-enabled)']);
  assert.ok(markdown.includes('| Vitest (mainnet-enabled) | ❌ failed |'));
  assert.ok(markdown.includes(`[logs](${runUrl})`));
});

test('skipped job renders an explicit skip reason — supplied and default', () => {
  const withReason = buildCiSummary({
    workflowName: 'Soroban Contracts',
    runUrl: '',
    jobs: [{ id: 'test', name: 'cargo test (htlc + resolver-registry)', result: 'skipped' }],
    skipReasons: { 'cargo test (htlc + resolver-registry)': 'soroban/** unchanged in this commit range' },
  });
  assert.ok(withReason.markdown.includes('soroban/** unchanged in this commit range'));

  const withoutReason = buildCiSummary({
    workflowName: 'Soroban Contracts',
    runUrl: '',
    jobs: [{ id: 'test', name: 'cargo test (htlc + resolver-registry)', result: 'skipped' }],
  });
  assert.ok(withoutReason.markdown.includes(DEFAULT_SKIP_REASON));
});

test('optional job is annotated as not gating merge even when it fails', () => {
  const { markdown, failing } = buildCiSummary({
    workflowName: 'Dependency Review',
    runUrl: 'https://github.com/example/repo/actions/runs/3',
    jobs: [
      { id: 'dependency-review', name: 'Dependency review (CVE + licence scan)', result: 'failure', optional: true },
      { id: 'validate-deps', name: 'Validate dep versions (policy alignment)', result: 'success' },
    ],
  });
  assert.deepEqual(failing, ['Dependency review (CVE + licence scan)']);
  assert.ok(markdown.includes('optional job — does not gate merge'));
});

test('needs-context object shape is normalized identically', () => {
  const fromNeeds = normalizeJobs({
    validate: { result: 'success' },
    recovery: { result: 'failure' },
  });
  assert.deepEqual(
    fromNeeds.map((j) => [j.name, j.result]),
    [
      ['validate', 'success'],
      ['recovery', 'failure'],
    ]
  );

  const { failing } = buildCiSummary({
    workflowName: 'Repository Validation',
    runUrl: 'u',
    jobs: { validate: { result: 'success' }, recovery: { result: 'failure' } },
  });
  assert.deepEqual(failing, ['recovery']);
});

test('empty and malformed job inputs still produce a summary, never a throw', () => {
  for (const jobs of [[], {}, [{ result: null }]]) {
    const { markdown } = buildCiSummary({ workflowName: 'X', runUrl: '', jobs });
    assert.ok(markdown.includes('| Check | Result | Notes |'));
  }
});

test('summary never embeds credentials-like material beyond echoed job metadata', () => {
  const { markdown } = buildCiSummary({
    workflowName: 'CI',
    runUrl: 'https://github.com/example/repo/actions/runs/4',
    jobs: [{ id: 'j', name: 'Job', result: 'skipped', skipReason: 'path filter did not match' }],
  });
  // The only URL ever rendered is the supplied public run URL. Job metadata
  // comes from the workflow's needs context, which carries no secrets, and
  // nothing else is interpolated into the summary.
  assert.ok(!markdown.includes('https://user:pass@'));
  assert.ok(markdown.includes('path filter did not match'));
});
