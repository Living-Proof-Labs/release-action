// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { evaluateGate } from '../gate.mjs';

const YAML = createRequire(new URL('../../semantic-release/package.json', import.meta.url))('yaml');

const actionDir = fileURLToPath(new URL('..', import.meta.url));
const allowedSkips = JSON.stringify({
  push: ['release-candidate'],
  workflow_dispatch: ['release-candidate'],
  merge_group: ['release-candidate'],
});

test('passes when all required jobs succeed on pull_request', () => {
  const needs = JSON.stringify({
    verify: { result: 'success' },
    'release-candidate': { result: 'success' },
  });
  assert.equal(
    evaluateGate({
      needsJson: needs,
      requiredJobsInput: 'verify, release-candidate',
      allowedSkipsJson: allowedSkips,
      eventName: 'pull_request',
    }),
    'Verification gate passed for pull_request',
  );
});

test('allows explicitly skipped release-candidate on push, workflow_dispatch, and merge_group', () => {
  const needs = JSON.stringify({
    verify: { result: 'success' },
    'release-candidate': { result: 'skipped' },
  });
  for (const eventName of ['push', 'workflow_dispatch', 'merge_group']) {
    assert.equal(
      evaluateGate({
        needsJson: needs,
        requiredJobsInput: 'verify release-candidate',
        allowedSkipsJson: allowedSkips,
        eventName,
      }),
      `Verification gate passed for ${eventName}`,
    );
  }
});

test('rejects skipped release-candidate on pull_request', () => {
  const needs = JSON.stringify({
    verify: { result: 'success' },
    'release-candidate': { result: 'skipped' },
  });
  assert.throws(
    () => evaluateGate({
      needsJson: needs,
      requiredJobsInput: 'verify, release-candidate',
      allowedSkipsJson: allowedSkips,
      eventName: 'pull_request',
    }),
    /Verification gate failed for pull_request: release-candidate=skipped/,
  );
});

test('rejects missing, failed, cancelled, and unexpectedly skipped jobs', () => {
  assert.throws(
    () => evaluateGate({
      needsJson: JSON.stringify({ verify: { result: 'success' } }),
      requiredJobsInput: 'verify, release-candidate',
      allowedSkipsJson: allowedSkips,
      eventName: 'pull_request',
    }),
    /release-candidate=missing/,
  );
  assert.throws(
    () => evaluateGate({
      needsJson: JSON.stringify({ verify: { result: 'failure' }, 'release-candidate': { result: 'success' } }),
      requiredJobsInput: 'verify, release-candidate',
      allowedSkipsJson: allowedSkips,
      eventName: 'pull_request',
    }),
    /verify=failure/,
  );
  assert.throws(
    () => evaluateGate({
      needsJson: JSON.stringify({ verify: { result: 'cancelled' }, 'release-candidate': { result: 'skipped' } }),
      requiredJobsInput: 'verify, release-candidate',
      allowedSkipsJson: allowedSkips,
      eventName: 'push',
    }),
    /verify=cancelled/,
  );
  assert.throws(
    () => evaluateGate({
      needsJson: JSON.stringify({ verify: { result: 'skipped' }, 'release-candidate': { result: 'skipped' } }),
      requiredJobsInput: 'verify, release-candidate',
      allowedSkipsJson: allowedSkips,
      eventName: 'push',
    }),
    /verify=skipped/,
  );
  assert.throws(
    () => evaluateGate({
      needsJson: JSON.stringify({
        verify: { result: 'success' },
        'release-candidate': { result: 'success' },
        extra: { result: 'failure' },
      }),
      requiredJobsInput: 'verify, release-candidate',
      allowedSkipsJson: allowedSkips,
      eventName: 'pull_request',
    }),
    /extra=failure/,
  );
});

test('rejects invalid inputs', () => {
  assert.throws(
    () => evaluateGate({ needsJson: '{}', requiredJobsInput: '', eventName: 'pull_request' }),
    /required-jobs/,
  );
  assert.throws(
    () => evaluateGate({ needsJson: 'not-json', requiredJobsInput: 'verify', eventName: 'pull_request' }),
    /needs is not valid JSON/,
  );
  assert.throws(
    () => evaluateGate({ needsJson: '{}', requiredJobsInput: 'verify', eventName: '' }),
    /event-name is required/,
  );
});

test('action.yml wires composite step to gate.mjs with no checkout or installs', () => {
  const action = YAML.parse(readFileSync(join(actionDir, 'action.yml'), 'utf8'));
  assert.equal(action.runs.using, 'composite');
  assert.equal(action.runs.steps.length, 1);
  assert.equal(action.runs.steps[0].run, 'node "$GATE_ACTION_PATH/gate.mjs"');
  for (const [name, input] of Object.entries(action.inputs)) {
    assert.doesNotMatch(input.description, /\$\{\{/, `input ${name} description must not contain GitHub Actions expressions`);
  }

  const stdout = execFileSync(process.execPath, [join(actionDir, 'gate.mjs')], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GATE_NEEDS_JSON: JSON.stringify({ verify: { result: 'success' }, 'release-candidate': { result: 'success' } }),
      GATE_REQUIRED_JOBS: 'verify, release-candidate',
      GATE_ALLOWED_SKIPS: allowedSkips,
      GATE_EVENT_NAME: 'pull_request',
    },
  });
  assert.equal(stdout.trim(), 'Verification gate passed for pull_request');
});
