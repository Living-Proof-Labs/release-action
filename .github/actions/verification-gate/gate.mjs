// SPDX-License-Identifier: Apache-2.0
import { pathToFileURL } from 'node:url';

export function parseRequiredJobs(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('required-jobs must name at least one job');
  }
  const jobs = [...new Set(input.split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
  if (jobs.length === 0) {
    throw new Error('required-jobs must name at least one job');
  }
  return jobs;
}

export function parseJsonObject(raw, label) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${label} must be a JSON object`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}

export function evaluateGate({
  needsJson,
  requiredJobsInput,
  allowedSkipsJson = '{}',
  eventName,
}) {
  if (typeof eventName !== 'string' || !eventName.trim()) {
    throw new Error('event-name is required');
  }
  const requiredJobs = parseRequiredJobs(requiredJobsInput);
  const needs = parseJsonObject(needsJson, 'needs');
  const allowedByEvent = parseJsonObject(allowedSkipsJson, 'allowed-skips');

  const rawAllowed = Object.hasOwn(allowedByEvent, eventName) ? allowedByEvent[eventName] : [];
  if (!Array.isArray(rawAllowed) || !rawAllowed.every(item => typeof item === 'string' && item.trim())) {
    throw new Error(`allowed-skips[${eventName}] must be an array of job names`);
  }
  const allowedSkips = new Set(rawAllowed);

  const missing = requiredJobs.filter(job => !Object.hasOwn(needs, job));
  const bad = [];
  for (const job of missing) {
    bad.push(`${job}=missing`);
  }
  for (const job of new Set([...requiredJobs, ...Object.keys(needs)])) {
    if (!Object.hasOwn(needs, job)) continue;
    const result = needs[job]?.result;
    if (result === 'success') continue;
    if (result === 'skipped' && allowedSkips.has(job)) continue;
    bad.push(`${job}=${result ?? 'unknown'}`);
  }

  if (bad.length > 0) {
    throw new Error(`Verification gate failed for ${eventName}: ${bad.join(', ')}`);
  }
  return `Verification gate passed for ${eventName}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const message = evaluateGate({
      needsJson: process.env.GATE_NEEDS_JSON,
      requiredJobsInput: process.env.GATE_REQUIRED_JOBS,
      allowedSkipsJson: process.env.GATE_ALLOWED_SKIPS ?? '{}',
      eventName: process.env.GATE_EVENT_NAME,
    });
    console.log(message);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
