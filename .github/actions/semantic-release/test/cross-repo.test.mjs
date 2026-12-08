// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const execFileAsync = promisify(execFile);
const actionSourceDir = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));

function parseOutputs(text) {
  const result = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const idx = line.indexOf('=');
    assert.ok(idx > 0, `expected key=value output line, got: ${line}`);
    result[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return result;
}

async function startMockGitHubApi() {
  const requests = [];
  const releases = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : null;
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, body });

    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && url.pathname === '/repos/example/caller-app') {
      res.end(JSON.stringify({
        full_name: 'example/caller-app',
        clone_url: 'https://github.com/example/caller-app.git',
        html_url: 'https://github.com/example/caller-app',
        permissions: { push: true },
        default_branch: 'main',
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/repos/example/caller-app/releases/tags/')) {
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/repos/example/caller-app/releases') {
      res.end(JSON.stringify(releases));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/repos/example/caller-app/releases') {
      const id = releases.length + 1;
      const created = {
        id,
        tag_name: body.tag_name,
        name: body.name ?? body.tag_name,
        body: body.body ?? '',
        draft: Boolean(body.draft),
        prerelease: Boolean(body.prerelease),
        target_commitish: body.target_commitish,
        html_url: `https://github.com/example/caller-app/releases/tag/${body.tag_name}`,
      };
      releases.push(created);
      res.statusCode = 201;
      res.end(JSON.stringify(created));
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/repos/example/caller-app/commits/')) {
      res.end(JSON.stringify({ pulls: [] }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: `Unexpected ${req.method} ${url.pathname}` }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    apiUrl: `http://127.0.0.1:${address.port}`,
    requests,
    releases,
    close: () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

test('pinned cross-repo workflows use extracted action and target caller history and releases', async () => {
  for (const workflowPath of [
    '.github/workflows/semantic-release.yml',
    '.github/workflows/semantic-release-candidate.yml',
  ]) {
    const workflow = YAML.parse(await readFile(join(repoRoot, workflowPath), 'utf8'));
    const job = Object.values(workflow.jobs)[0];
    const checkout = job.steps[0];
    const source = await readFile(join(repoRoot, workflowPath), 'utf8');
    // actions/checkout v4 runs on Node 20. v5 and newer run on Node 24.
    const pin = source.match(/uses: actions\/checkout@([0-9a-f]{40}) # v(\d+)\.\d+\.\d+/);
    assert.ok(pin, `${workflowPath} must pin actions/checkout by commit SHA and version comment`);
    assert.ok(Number(pin[2]) >= 5, `${workflowPath} checkout v${pin[2]} targets deprecated Node 20`);
    assert.equal(checkout.uses, `actions/checkout@${pin[1]}`);
    assert.equal(checkout.with.repository, undefined, `${workflowPath} must check out the caller repository`);
    assert.equal(checkout.with['fetch-depth'], 0);
    const actionStep = job.steps.at(-1);
    assert.equal(actionStep.uses, '$/.github/actions/semantic-release');
  }

  const root = await mkdtemp(join(tmpdir(), 'cross-repo-release-'));
  const actionRemote = join(root, 'release-action-remote.git');
  const actionRepo = join(root, 'release-action-checkout');
  const callerRemote = join(root, 'caller-remote.git');
  const callerRepo = join(root, 'caller-checkout');
  const api = await startMockGitHubApi();

  const gitEnv = {
    GIT_ALLOW_PROTOCOL: 'file',
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Cross Repo Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Cross Repo Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (cwd, ...args) => execFileSync('git', args, {
    cwd, env: gitEnv, encoding: 'utf8', stdio: 'pipe',
  }).trim();

  try {
    // 1. Set up a separate pinned release-action repository with its own distinct history/tags.
    execFileSync('git', ['init', '--bare', '--initial-branch=main', actionRemote], { env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['clone', actionRemote, actionRepo], { env: gitEnv, stdio: 'pipe' });
    const pinnedActionDir = join(actionRepo, '.github/actions/semantic-release');
    await mkdir(pinnedActionDir, { recursive: true });
    for (const file of [
      'action.yml', 'notes-recovery.mjs', 'package.json', 'package-lock.json',
      'plan.mjs', 'release.config.mjs', 'run.mjs', 'verify-plan.mjs',
    ]) {
      await cp(join(actionSourceDir, file), join(pinnedActionDir, file));
    }
    await symlink(join(actionSourceDir, 'node_modules'), join(pinnedActionDir, 'node_modules'));
    git(actionRepo, 'add', '.github/actions/semantic-release');
    git(actionRepo, 'commit', '-m', 'feat!: unrelated release-action major version');
    git(actionRepo, 'tag', 'v9.9.9');
    git(actionRepo, 'push', 'origin', 'main', '--tags');
    git(actionRepo, 'checkout', '--detach', 'v9.9.9');
    const actionHead = git(actionRepo, 'rev-parse', 'HEAD');

    // 2. Set up a disposable caller repository with its own remote, tags, and commits.
    execFileSync('git', ['init', '--bare', '--initial-branch=main', callerRemote], { env: gitEnv, stdio: 'pipe' });
    execFileSync('git', ['clone', callerRemote, callerRepo], { env: gitEnv, stdio: 'pipe' });
    git(callerRepo, 'config', `url.file://${callerRemote}.insteadOf`, 'https://github.com/example/caller-app.git');
    git(callerRepo, 'commit', '--allow-empty', '-m', 'feat: initial caller release');
    git(callerRepo, 'tag', 'v1.2.3');
    git(callerRepo, 'push', 'origin', 'main', '--tags');
    const baseSha = git(callerRepo, 'rev-parse', 'HEAD');
    git(callerRepo, 'commit', '--allow-empty', '-m', 'feat: caller capability');
    git(callerRepo, 'push', 'origin', 'main');
    const featHead = git(callerRepo, 'rev-parse', 'HEAD');

    const runAction = async (extraEnv, outputName) => {
      const outputFile = join(root, outputName);
      await writeFile(outputFile, '');
      await execFileAsync(process.execPath, [join(pinnedActionDir, 'run.mjs')], {
        cwd: callerRepo,
        env: {
          ...gitEnv,
          CI: 'true',
          GITHUB_ACTIONS: 'true',
          GITHUB_WORKSPACE: callerRepo,
          GITHUB_OUTPUT: outputFile,
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_API_URL: api.apiUrl,
          GITHUB_REPOSITORY: 'example/caller-app',
          GITHUB_RUN_NUMBER: '7',
          GITHUB_RUN_ID: '7001',
          GITHUB_RUN_ATTEMPT: '1',
          RELEASE_ACTION_PATH: pinnedActionDir,
          ...extraEnv,
        },
        encoding: 'utf8',
      });
      return parseOutputs(await readFile(outputFile, 'utf8'));
    };

    // 3. Candidate mode evaluates caller history and performs zero writes.
    const candidateOutputs = await runAction({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REF: 'refs/pull/42/merge',
      RELEASE_DRY_RUN: 'true',
      RELEASE_CANDIDATE: 'true',
      RELEASE_PLAN_ONLY: 'true',
      RELEASE_EXPECTED_COMMIT: featHead,
      RELEASE_EXPECTED_BASE: baseSha,
      RELEASE_PR_NUMBER: '42',
    }, 'candidate.out');
    assert.equal(candidateOutputs.version, '1.3.0');
    assert.equal(candidateOutputs['git-tag'], 'v1.3.0');
    assert.equal(candidateOutputs['semver-version'], '1.3.0-pr.42.7.1');
    assert.equal(candidateOutputs.commit, featHead);
    assert.equal(candidateOutputs.published, 'false');
    assert.equal(candidateOutputs['draft-created'], 'false');
    assert.equal(api.requests.length, 0, 'candidate mode must not call GitHub API');
    assert.equal(git(callerRepo, 'ls-remote', '--tags', 'origin'), `${baseSha}\trefs/tags/v1.2.3`);
    assert.equal(git(actionRepo, 'ls-remote', '--tags', 'origin'), `${actionHead}\trefs/tags/v9.9.9`);

    // 4. Draft release lands in the caller repository, not release-action.
    const draftOutputs = await runAction({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: featHead,
      GITHUB_TOKEN: 'ghs_disposableCallerToken0001',
      RELEASE_DRY_RUN: 'false',
      RELEASE_DRAFT: 'true',
      RELEASE_CANDIDATE: 'false',
      RELEASE_PLAN_ONLY: 'false',
    }, 'draft.out');
    assert.equal(draftOutputs['draft-created'], 'true');
    assert.equal(draftOutputs.published, 'false');
    assert.equal(draftOutputs.version, '1.3.0');
    assert.equal(draftOutputs['git-tag'], 'v1.3.0');
    assert.equal(draftOutputs.commit, featHead);
    assert.equal(draftOutputs['release-url'], 'https://github.com/example/caller-app/releases/tag/v1.3.0');
    assert.equal(api.releases.length, 1);
    assert.equal(api.releases[0].tag_name, 'v1.3.0');
    assert.equal(api.releases[0].draft, true);
    assert.equal(git(callerRepo, 'rev-parse', 'v1.3.0'), featHead);

    // 5. Published release lands in the caller repository, not release-action.
    git(callerRepo, 'commit', '--allow-empty', '-m', 'fix: caller patch');
    git(callerRepo, 'push', 'origin', 'main');
    const fixHead = git(callerRepo, 'rev-parse', 'HEAD');

    const publishOutputs = await runAction({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: fixHead,
      GITHUB_TOKEN: 'ghs_disposableCallerToken0002',
      RELEASE_DRY_RUN: 'false',
      RELEASE_DRAFT: 'false',
      RELEASE_CANDIDATE: 'false',
      RELEASE_PLAN_ONLY: 'false',
    }, 'publish.out');
    assert.equal(publishOutputs.published, 'true');
    assert.equal(publishOutputs['draft-created'], 'false');
    assert.equal(publishOutputs.version, '1.3.1');
    assert.equal(publishOutputs['git-tag'], 'v1.3.1');
    assert.equal(publishOutputs.commit, fixHead);
    assert.equal(publishOutputs['release-url'], 'https://github.com/example/caller-app/releases/tag/v1.3.1');
    assert.equal(api.releases.length, 2);
    assert.equal(api.releases[1].tag_name, 'v1.3.1');
    assert.equal(api.releases[1].draft, false);
    assert.equal(git(callerRepo, 'rev-parse', 'v1.3.1'), fixHead);

    // 6. Verify release-action remote and requests stayed completely untouched.
    assert.ok(api.requests.every(r => r.path.startsWith('/repos/example/caller-app')));
    assert.equal(git(actionRepo, 'ls-remote', '--tags', 'origin'), `${actionHead}\trefs/tags/v9.9.9`);
    assert.equal(git(actionRepo, 'rev-parse', 'HEAD'), actionHead);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});
