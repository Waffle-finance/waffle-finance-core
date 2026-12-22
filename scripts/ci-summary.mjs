#!/usr/bin/env node
/**
 * scripts/ci-summary.mjs
 *
 * Publishes a stable, package/job-level CI summary for a workflow run.
 *
 * Why: this is a monorepo whose checks fan out across six workflows and many
 * per-package jobs. When several recursive package checks fail, locating the
 * responsible package from the red X alone is slow. This script renders one
 * small markdown table — job name, result, and an explicit note for skipped
 * or optional jobs — and appends it to the GitHub step summary.
 *
 * Safety rules (these are the acceptance criteria, so they are load-bearing):
 *
 *   1. The summary is INFORMATIONAL ONLY. It never runs a package check, so
 *      it cannot turn a failed required check into a successful workflow:
 *      failing jobs still fail their own steps and the workflow run.
 *   2. The script exits 0 whenever it produced a summary — including when
 *      every listed job failed. Only invalid usage/JSON fails the summary
 *      step itself, and that failure is additive: the required checks'
 *      results are untouched.
 *   3. Summaries stay small: one row per job plus one run link. Raw logs are
 *      never copied into the summary.
 *   4. No secrets: the only inputs are job names/results and the public run
 *      URL, which contains no credentials. Anything else in the `needs`
 *      context is ignored.
 *
 * Inputs (environment variables):
 *   CI_SUMMARY_JOBS       JSON object of { jobId: { result: 'success' |
 *                         'failure' | 'cancelled' | 'skipped', ... } } — the
 *                         GitHub Actions `needs` context serialized with
 *                         toJSON(). A JSON array of { id, name, result,
 *                         optional?, skipReason? } is also accepted (that is
 *                         the shape used by the unit tests).
 *   CI_SUMMARY_RUN_URL    Public URL of the workflow run (link target for
 *                         failing-log navigation).
 *   CI_SUMMARY_WORKFLOW   Optional human name of the workflow (header only).
 *   CI_SUMMARY_OPTIONAL   Optional JSON array of job names that do not gate
 *                         merges (rendered with an explicit note).
 *   CI_SUMMARY_SKIP_REASONS
 *                         Optional JSON object mapping job name -> explicit
 *                         skip reason. Jobs absent from the map get the
 *                         default reason (path filter / job condition).
 *
 * Output:
 *   - Markdown written to stdout.
 *   - Same markdown appended to $GITHUB_STEP_SUMMARY when that file is set.
 *
 * Exit codes:
 *   0  Summary produced (regardless of job results).
 *   2  Invalid usage — missing/unparseable input. Never used to signal that
 *      a package check failed.
 */

import fs from 'fs';
import { pathToFileURL } from 'url';

// ── Pure helpers (exported for unit tests) ──────────────────────────────────

export const RESULT_BADGES = {
  success: '✅ pass',
  failure: '❌ failed',
  cancelled: '⛔ cancelled',
  skipped: '⏭ skipped',
};

export const DEFAULT_SKIP_REASON =
  'not executed in this run — workflow path filter or job condition did not match';

/**
 * Normalize the accepted job-input shapes into
 * [{ id, name, result, optional, skipReason }].
 */
export function normalizeJobs(input) {
  const jobs = [];

  const push = (entry, fallbackId) => {
    if (!entry || typeof entry !== 'object') return;
    const result = typeof entry.result === 'string' ? entry.result.toLowerCase() : 'unknown';
    jobs.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : fallbackId,
      name: typeof entry.name === 'string' && entry.name
        ? entry.name
        : (typeof entry.id === 'string' && entry.id ? entry.id : fallbackId),
      result,
      optional: entry.optional === true,
      skipReason: typeof entry.skipReason === 'string' ? entry.skipReason : undefined,
    });
  };

  if (Array.isArray(input)) {
    for (const entry of input) push(entry, 'job');
    return jobs;
  }

  if (input && typeof input === 'object') {
    for (const [jobId, value] of Object.entries(input)) {
      if (value && typeof value === 'object') {
        push({ id: jobId, name: value.name ?? jobId, result: value.result, optional: value.optional, skipReason: value.skipReason }, jobId);
      } else if (typeof value === 'string') {
        push({ id: jobId, result: value }, jobId);
      }
    }
  }

  return jobs;
}

/**
 * Build the summary markdown. Pure: no IO, no env reads.
 *
 * Returns { markdown, failing } where `failing` lists the names of failed
 * (required or not) jobs so callers/tests can assert coverage without
 * parsing markdown.
 */
export function buildCiSummary({ workflowName = 'CI', runUrl = '', jobs = [], optionalJobs = [], skipReasons = {} }) {
  const normalized = normalizeJobs(jobs).map((job) => ({
    ...job,
    optional: job.optional || optionalJobs.includes(job.name) || optionalJobs.includes(job.id),
    skipReason: job.skipReason ?? skipReasons[job.name] ?? skipReasons[job.id],
  }));

  const lines = [];
  lines.push(`## CI summary — ${workflowName}`);
  lines.push('');
  lines.push('Informational overview of this run. It does not replace the required checks: any failing job above still fails this workflow run.');
  lines.push('');
  lines.push(`Run and per-job logs: ${runUrl ? runUrl : '(run URL unavailable)'}`);
  lines.push('');
  lines.push('| Check | Result | Notes |');
  lines.push('|---|---|---|');

  const failing = [];

  for (const job of normalized) {
    const badge = RESULT_BADGES[job.result] ?? `❔ ${job.result}`;
    const notes = [];

    if (job.result === 'failure') {
      failing.push(job.name);
      notes.push(runUrl ? `[logs](${runUrl}) — open this job in the run page for the failing step` : 'open this job in the run page for the failing step');
    }
    if (job.result === 'skipped') {
      notes.push(job.skipReason ?? DEFAULT_SKIP_REASON);
    }
    if (job.result === 'cancelled') {
      notes.push('cancelled before completing — superseded run or manual cancel');
    }
    if (job.optional) {
      notes.push('optional job — does not gate merge; see its own logs for detail');
    }
    if (job.result === 'unknown') {
      notes.push('no result reported for this job');
    }

    lines.push(`| ${job.name} | ${badge} | ${notes.join('; ') || '—'} |`);
  }

  if (normalized.length === 0) {
    lines.push('| (no jobs reported results for this run) | — | — |');
  }

  lines.push('');

  return { markdown: lines.join('\n'), failing };
}

// ── CLI entry point ──────────────────────────────────────────────────────────

function parseJsonEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`ci-summary: ${name} is set but is not valid JSON: ${err.message}`);
    process.exit(2);
  }
}

function main() {
  const rawJobs = process.env.CI_SUMMARY_JOBS;
  if (!rawJobs) {
    console.error('ci-summary: CI_SUMMARY_JOBS is required (toJSON(needs) from the workflow).');
    process.exit(2);
  }

  const jobs = parseJsonEnv('CI_SUMMARY_JOBS', []);
  const optionalJobs = parseJsonEnv('CI_SUMMARY_OPTIONAL', []);
  const skipReasons = parseJsonEnv('CI_SUMMARY_SKIP_REASONS', {});
  const workflowName = process.env.CI_SUMMARY_WORKFLOW || 'CI';
  const runUrl = process.env.CI_SUMMARY_RUN_URL || '';

  const { markdown, failing } = buildCiSummary({ workflowName, runUrl, jobs, optionalJobs, skipReasons });

  console.log(markdown);

  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    fs.appendFileSync(summaryFile, `${markdown}\n`);
  }

  // Informational echo only. Exiting non-zero here would risk making the
  // summary step the visible failure while a real required-check failure is
  // what the contributor needs to see first, so failures are reported, never
  // signaled through the exit code.
  if (failing.length > 0) {
    console.log(`ci-summary: ${failing.length} job(s) failed in this run — see the table rows above.`);
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main();
}
