// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const YAML = createRequire(new URL('../.github/actions/semantic-release/package.json', import.meta.url))('yaml');

const DEPLOY_DOCS_IF = "!cancelled() && needs.build-manual.result == 'success' && needs.publish-tooling.result != 'failure' && needs.verify.result != 'failure'";
const BUILD_MANUAL_IF = "!cancelled() && github.ref == 'refs/heads/main' && (needs.release.outputs.published == 'true' || needs.publish-tooling.result == 'success') && needs.release.outputs.version != '' && needs.release.outputs.git-tag == format('v{0}', needs.release.outputs.version) && needs.release.outputs.commit == github.sha";
const RELEASE_IF = "github.ref == 'refs/heads/main' && vars.RELEASES_ENABLED != 'false'";

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function parseYaml(rel) {
  return YAML.parse(read(rel));
}

function needsList(needs) {
  if (needs == null) return [];
  return Array.isArray(needs) ? needs : [needs];
}

function assertNoAlways(jobName, condition) {
  assert.equal(typeof condition, 'string', `${jobName} if: must be a string`);
  assert.doesNotMatch(condition, /always\s*\(/, `${jobName} must not use always()`);
}

test('repository manual scaffold and deploy-docs job remain present', () => {
  for (const rel of [
    'docs/index.md',
    'docs/contribute.md',
    'docs-brand.lock.json',
    'tools/manual/build.py',
    'tools/manual/mkdocs.yml',
    '.github/workflows/manual.yml',
  ]) {
    assert.ok(existsSync(path.join(ROOT, rel)), `missing manual file: ${rel}`);
  }
  const releaseYml = read('.github/workflows/release.yml');
  assert.match(releaseYml, /^  deploy-docs:/m, 'missing deploy-docs job in release.yml');
});

test('deploy-docs, build-manual, and release conditions stay pinned', () => {
  const workflow = parseYaml('.github/workflows/release.yml');
  const deploy = workflow.jobs['deploy-docs'];
  const build = workflow.jobs['build-manual'];
  const release = workflow.jobs.release;

  assert.deepEqual(needsList(deploy.needs), ['release', 'build-manual', 'publish-tooling', 'verify']);
  assert.equal(deploy.if, DEPLOY_DOCS_IF);
  assert.match(deploy.if, /!cancelled\(\)/);
  assert.match(deploy.if, /needs\.build-manual\.result == 'success'/);
  assert.match(deploy.if, /needs\.publish-tooling\.result != 'failure'/);
  assert.match(deploy.if, /needs\.verify\.result != 'failure'/);
  assertNoAlways('deploy-docs', deploy.if);

  assert.deepEqual(needsList(build.needs), ['release', 'publish-tooling']);
  assert.equal(build.if, BUILD_MANUAL_IF);
  assert.match(build.if, /!cancelled\(\)/);
  assertNoAlways('build-manual', build.if);

  // release has run independently of verify since 404ef74. There is no
  // release -> verify needs edge to drop; pin that independence.
  assert.equal(release.needs, undefined, 'release must not need verify');
  assert.deepEqual(needsList(release.needs), []);
  assert.equal(release.if, RELEASE_IF);
  assertNoAlways('release', release.if);
});

test('every workflow file parses as YAML', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.ok(files.includes('release.yml'));
  assert.ok(files.length > 0);
  for (const name of files) {
    const text = readFileSync(path.join(dir, name), 'utf8');
    let doc;
    try {
      doc = YAML.parse(text);
    } catch (error) {
      throw new Error(`${name} is not valid YAML: ${error.message}`, { cause: error });
    }
    assert.ok(doc && typeof doc === 'object' && !Array.isArray(doc), `${name} must parse as a YAML mapping`);
  }
});

test('manual workflow runs on pull requests and on push to main', () => {
  const manual = parseYaml('.github/workflows/manual.yml');
  assert.deepEqual(manual.on.pull_request.types, ['opened', 'synchronize', 'reopened', 'edited']);
  assert.ok(manual.on.push, 'manual.yml must run on push');
  assert.deepEqual(manual.on.push.branches, ['main']);
});

test('mkdocs site_url is the published manual address', () => {
  const mkdocs = parseYaml('tools/manual/mkdocs.yml');
  assert.equal(mkdocs.site_url, 'https://docs.livingprooflabs.com/release-action/');
});

test('python bytecode is gitignored and not tracked', () => {
  const ignore = read('.gitignore');
  assert.match(ignore, /^__pycache__\/$/m);
  assert.match(ignore, /^\*\.pyc$/m);
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  const bad = tracked.split('\0').filter((file) => file.endsWith('.pyc') || file.split('/').includes('__pycache__'));
  assert.deepEqual(bad, []);
});
