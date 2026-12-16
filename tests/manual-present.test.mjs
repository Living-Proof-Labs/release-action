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

const DEPLOY_DOCS_IF = "!cancelled() && needs.build-manual.result == 'success' && (needs.publish-tooling.result == 'success' || needs.publish-tooling.result == 'skipped') && (needs.verify.result == 'success' || needs.verify.result == 'skipped')";
const BUILD_MANUAL_IF = "!cancelled() && github.ref == 'refs/heads/main' && needs.release.result == 'success' && ((needs.release.outputs.published == 'true' && needs.publish-tooling.result == 'skipped') || (needs.release.outputs.draft-created == 'true' && needs.publish-tooling.result == 'success')) && needs.release.outputs.version != '' && needs.release.outputs.git-tag == format('v{0}', needs.release.outputs.version) && needs.release.outputs.commit == github.sha";
const RELEASE_IF = "!cancelled() && github.ref == 'refs/heads/main' && vars.RELEASES_ENABLED != 'false' && needs.verify.result == 'success'";
const PUBLISH_TOOLING_IF = "!cancelled() && needs.verify.result == 'success' && needs.verify.outputs.image-changed == 'true' && needs.release.result == 'success' && needs.release.outputs.draft-created == 'true'";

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

test('repository manual scaffold and deploy-docs job remain present', () => {
  for (const rel of [
    'docs/index.md',
    'docs/contribute.md',
    'tools/manual/build.py',
    'tools/manual/mkdocs.yml',
    '.github/workflows/manual.yml',
  ]) {
    assert.ok(existsSync(path.join(ROOT, rel)), `missing manual file: ${rel}`);
  }
  const manualYml = read('.github/workflows/manual.yml');
  assert.match(manualYml, /build-manual@/, 'missing build-manual action in manual.yml');
  const releaseYml = read('.github/workflows/release.yml');
  assert.match(releaseYml, /build-manual@/, 'missing build-manual action in release.yml');
  assert.match(releaseYml, /^  deploy-docs:/m, 'missing deploy-docs job in release.yml');
});

test('deploy-docs, build-manual, and release conditions stay pinned', () => {
  const workflow = parseYaml('.github/workflows/release.yml');
  const deploy = workflow.jobs['deploy-docs'];
  const build = workflow.jobs['build-manual'];
  const release = workflow.jobs.release;
  const publish = workflow.jobs['publish-tooling'];
  const verify = workflow.jobs.verify;

  assert.deepEqual(needsList(deploy.needs), ['release', 'build-manual', 'publish-tooling', 'verify']);
  assert.equal(deploy.if, DEPLOY_DOCS_IF);

  assert.deepEqual(needsList(build.needs), ['release', 'publish-tooling']);
  assert.equal(build.if, BUILD_MANUAL_IF);

  // Release-first: verify gates release, and tooling changes create a draft so
  // publish-tooling can attach evidence assets before the release becomes immutable.
  assert.deepEqual(needsList(release.needs), ['verify']);
  assert.equal(release.if, RELEASE_IF);
  assert.equal(release.with['draft-release'], "${{ needs.verify.outputs.image-changed == 'true' }}");

  assert.deepEqual(needsList(publish.needs), ['verify', 'release']);
  assert.equal(publish.if, PUBLISH_TOOLING_IF);

  assert.equal(verify.if, undefined);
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

test('manual workflow runs on pull requests, push to main, and merge group', () => {
  const manual = parseYaml('.github/workflows/manual.yml');
  assert.deepEqual(manual.on.pull_request.types, ['opened', 'synchronize', 'reopened', 'edited', 'closed']);
  assert.deepEqual(manual.on.push.branches, ['main']);
  assert.ok(manual.on.merge_group, 'manual.yml must run on merge_group');
  assert.deepEqual(manual.on.merge_group.types, ['checks_requested']);
});

const JOB_RESULTS = ['success', 'skipped', 'failure', 'cancelled'];

function evaluateExpression(expression, values, requiredTokens) {
  let source = expression;
  for (const [token, replacement] of values) {
    if (requiredTokens.includes(token)) {
      assert.equal(source.includes(token), true, `if expression must mention ${token}`);
    }
    source = source.replaceAll(token, replacement);
  }
  let index = 0;
  const skip = () => { while (source[index] === ' ') index += 1; };
  const primary = () => {
    skip();
    if (source[index] === '!') { index += 1; return !primary(); }
    if (source[index] === '(') {
      index += 1;
      const value = or();
      skip();
      assert.equal(source[index], ')');
      index += 1;
      return value;
    }
    if (source.startsWith('true', index)) { index += 4; return true; }
    if (source.startsWith('false', index)) { index += 5; return false; }
    if (source[index] === "'") {
      const end = source.indexOf("'", index + 1);
      assert.notEqual(end, -1);
      const value = source.slice(index + 1, end);
      index = end + 1;
      return value;
    }
    assert.fail(`cannot evaluate expression at ${JSON.stringify(source.slice(index))}`);
  };
  const equality = () => {
    const left = primary();
    skip();
    if (source.startsWith('!=', index)) {
      index += 2;
      return left !== primary();
    }
    if (!source.startsWith('==', index)) return left;
    index += 2;
    return left === primary();
  };
  const and = () => {
    let value = equality();
    for (;;) {
      skip();
      if (!source.startsWith('&&', index)) return value;
      index += 2;
      const right = equality();
      value = Boolean(value) && Boolean(right);
    }
  };
  const or = () => {
    let value = and();
    for (;;) {
      skip();
      if (!source.startsWith('||', index)) return value;
      index += 2;
      const right = and();
      value = Boolean(value) || Boolean(right);
    }
  };
  const value = or();
  skip();
  assert.equal(index, source.length, `trailing expression: ${source.slice(index)}`);
  return value;
}

function evaluateDeployDocs(expression, values) {
  return evaluateExpression(
    expression,
    [
      ['cancelled()', values.cancelled ? 'true' : 'false'],
      ['needs.build-manual.result', `'${values.buildManual}'`],
      ['needs.publish-tooling.result', `'${values.publishTooling}'`],
      ['needs.verify.result', `'${values.verify}'`],
    ],
    ['cancelled()', 'needs.build-manual.result', 'needs.publish-tooling.result', 'needs.verify.result'],
  );
}

test('deploy-docs accepts only success or skipped for publish-tooling and verify', () => {
  const expression = parseYaml('.github/workflows/release.yml').jobs['deploy-docs'].if;
  const allowed = new Set(['success', 'skipped']);
  for (const publishTooling of JOB_RESULTS) {
    for (const verify of JOB_RESULTS) {
      assert.equal(
        evaluateDeployDocs(expression, { cancelled: false, buildManual: 'success', publishTooling, verify }),
        allowed.has(publishTooling) && allowed.has(verify),
        `publish-tooling=${publishTooling} verify=${verify}`,
      );
    }
  }
  assert.equal(evaluateDeployDocs(expression, {
    cancelled: true, buildManual: 'success', publishTooling: 'success', verify: 'success',
  }), false, 'a cancelled run must not deploy');
  assert.equal(evaluateDeployDocs(expression, {
    cancelled: false, buildManual: 'failure', publishTooling: 'success', verify: 'success',
  }), false, 'a failed manual build must not deploy');
  assert.equal(evaluateDeployDocs(expression, {
    cancelled: false, buildManual: 'skipped', publishTooling: 'skipped', verify: 'success',
  }), false, 'a skipped manual build must not deploy');
});

test('publish-tooling runs only on verified image changes with a draft release', () => {
  const expression = parseYaml('.github/workflows/release.yml').jobs['publish-tooling'].if;
  for (const verify of JOB_RESULTS) {
    for (const release of JOB_RESULTS) {
      for (const imageChanged of ['true', 'false']) {
        for (const draftCreated of ['true', 'false']) {
          const actual = evaluateExpression(
            expression,
            [
              ['cancelled()', 'false'],
              ['needs.verify.result', `'${verify}'`],
              ['needs.verify.outputs.image-changed', `'${imageChanged}'`],
              ['needs.release.result', `'${release}'`],
              ['needs.release.outputs.draft-created', `'${draftCreated}'`],
            ],
            ['cancelled()', 'needs.verify.result', 'needs.verify.outputs.image-changed', 'needs.release.result', 'needs.release.outputs.draft-created'],
          );
          assert.equal(
            actual,
            verify === 'success' && release === 'success' && imageChanged === 'true' && draftCreated === 'true',
            `verify=${verify} release=${release} imageChanged=${imageChanged} draftCreated=${draftCreated}`,
          );
        }
      }
    }
  }
});

test('build-manual requires published-with-skipped or draft-with-published-tooling on main', () => {
  const expression = parseYaml('.github/workflows/release.yml').jobs['build-manual'].if;
  const evaluate = ({ cancelled = false, ref = 'refs/heads/main', release = 'success', published, draftCreated, publishTooling }) =>
    evaluateExpression(
      expression,
      [
        ['cancelled()', cancelled ? 'true' : 'false'],
        ['github.ref', `'${ref}'`],
        ['needs.release.result', `'${release}'`],
        ['needs.release.outputs.published', `'${published}'`],
        ['needs.release.outputs.draft-created', `'${draftCreated}'`],
        ['needs.publish-tooling.result', `'${publishTooling}'`],
        ["format('v{0}', needs.release.outputs.version)", "'v1.5.5'"],
        ['needs.release.outputs.version', "'1.5.5'"],
        ['needs.release.outputs.git-tag', "'v1.5.5'"],
        ['needs.release.outputs.commit', "'abc'"],
        ['github.sha', "'abc'"],
      ],
      ['cancelled()', 'github.ref', 'needs.release.result', 'needs.release.outputs.published', 'needs.release.outputs.draft-created', 'needs.publish-tooling.result'],
    );
  assert.equal(evaluate({ published: 'true', draftCreated: 'false', publishTooling: 'skipped' }), true);
  assert.equal(evaluate({ published: 'false', draftCreated: 'true', publishTooling: 'success' }), true);
  assert.equal(evaluate({ published: 'false', draftCreated: 'true', publishTooling: 'skipped' }), false);
  assert.equal(evaluate({ published: 'false', draftCreated: 'true', publishTooling: 'failure' }), false);
  assert.equal(evaluate({ release: 'failure', published: 'false', draftCreated: 'true', publishTooling: 'success' }), false);
  assert.equal(evaluate({ ref: 'refs/heads/other', published: 'true', draftCreated: 'false', publishTooling: 'skipped' }), false);
});

test('mkdocs site_url is the published manual address', () => {
  const mkdocs = parseYaml('tools/manual/mkdocs.yml');
  assert.equal(mkdocs.site_url, 'https://docs.livingprooflabs.com/release-action/');
});

test('python bytecode is gitignored', () => {
  const ignore = read('.gitignore');
  assert.match(ignore, /^__pycache__\/$/m);
  assert.match(ignore, /^\*\.pyc$/m);
});

test('python bytecode is not tracked', {
  skip: !existsSync(path.join(ROOT, '.git')) && 'Source-only tooling image has no Git index',
}, () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  const bad = tracked.split('\0').filter((file) => file.endsWith('.pyc') || file.split('/').includes('__pycache__'));
  assert.deepEqual(bad, []);
});

test('release publisher assembles the extracted manual into a separate Pages directory', () => {
  const { steps } = parseYaml('.github/workflows/release.yml').jobs['deploy-docs'];
  const extract = steps.find((step) => step.name === 'Extract release manual');
  const assemble = steps.find((step) => step.uses?.includes('/publish-pr-previews@'));
  const input = assemble.with['main-dir'];
  const output = assemble.with['output-dir'];
  assert.ok(input && output, 'the publisher needs explicit input and output directories');
  assert.notEqual(input, output, 'the publisher clears its output before copying');
  const branch = parseYaml('.github/workflows/manual.yml').jobs.manual.steps;
  const proof = branch.find((step) => step.uses?.includes('/publish-pr-previews@'));
  assert.equal(proof.uses, assemble.uses);
  assert.deepEqual(proof.with, assemble.with);
  assert.ok(branch.every((step) => !step.uses?.startsWith('actions/deploy-pages@')));
  assert.ok(extract.run.includes(`-C "${input}"`), 'assemble must read the extracted manual');
  assert.ok(extract.run.includes(`test -f "${input}/index.html"`));
  assert.equal(
    steps.filter((step) => step.uses?.startsWith('actions/upload-pages-artifact@')).length,
    0,
    'the preview publisher already uploads the default Pages artifact',
  );
});
