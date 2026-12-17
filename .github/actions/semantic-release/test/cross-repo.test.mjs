// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

async function startMockGitHubApi({ resolveRef } = {}) {
  const requests = [];
  const releases = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : null;
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization, body });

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
      const tag = url.pathname.slice('/repos/example/caller-app/releases/tags/'.length);
      const match = releases.find(entry => entry.tag_name === tag && !entry.draft);
      if (match) {
        res.end(JSON.stringify(match));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/repos/example/caller-app/git/ref/') && resolveRef) {
      const refName = url.pathname.slice('/repos/example/caller-app/git/ref/'.length);
      const sha = resolveRef(refName);
      if (sha) {
        res.end(JSON.stringify({ ref: `refs/${refName}`, object: { type: 'commit', sha } }));
        return;
      }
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
        published_at: body.draft ? null : '2026-12-15T00:00:00Z',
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
    const pin = source.match(/uses: actions\/checkout@([0-9a-f]{40}) # (v(\d+)\.\d+\.\d+)/);
    assert.ok(pin, `${workflowPath} must pin actions/checkout by commit SHA and version comment`);
    assert.ok(Number(pin[3]) >= 5, `${workflowPath} checkout ${pin[2]} targets deprecated Node 20`);
    assertVerifiedPinMatch(workflowPath, 'actions/checkout', pin[1], pin[2]);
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
  const refMap = new Map();
  const api = await startMockGitHubApi({ resolveRef: refName => refMap.get(refName) });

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
      'plan.mjs', 'release-notes.mjs', 'release.config.mjs', 'run.mjs', 'verify-plan.mjs',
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

    // 6. Explicit workflow_dispatch replay works with no gh binary on PATH (like the candidate container).
    refMap.set('heads/main', fixHead);
    refMap.set('tags/v1.3.1', fixHead);
    const gitOnlyBin = join(root, 'git-only-bin');
    await mkdir(gitOnlyBin);
    const gitExe = execFileSync('/bin/sh', ['-c', 'command -v git'], { env: gitEnv, encoding: 'utf8' }).trim();
    await symlink(gitExe, join(gitOnlyBin, 'git'));
    const replayToken = 'ghs_disposableReplayToken0003';
    const replayOutputs = await runAction({
      PATH: gitOnlyBin,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: fixHead,
      GITHUB_TOKEN: '',
      GH_TOKEN: replayToken,
      RELEASE_DRY_RUN: 'true',
      RELEASE_DRAFT: 'false',
      RELEASE_CANDIDATE: 'false',
      RELEASE_PLAN_ONLY: 'true',
      RELEASE_REPLAY_TAG: 'v1.3.1',
    }, 'replay.out');
    assert.equal(replayOutputs['semver-version'], '1.3.1');
    assert.equal(replayOutputs['pep440-version'], '1.3.1');
    assert.equal(replayOutputs['debian-version'], '1.3.1');
    assert.equal(replayOutputs.commit, fixHead);
    assert.equal(replayOutputs.published, 'false');
    assert.equal(replayOutputs['git-tag'], '');
    assert.ok(api.requests.some(
      r => r.path === '/repos/example/caller-app/releases/tags/v1.3.1' && r.authorization === `Bearer ${replayToken}`,
    ));

    // 7. Verify release-action remote and requests stayed completely untouched.
    assert.ok(api.requests.every(r => r.path.startsWith('/repos/example/caller-app')));
    assert.equal(git(actionRepo, 'ls-remote', '--tags', 'origin'), `${actionHead}\trefs/tags/v9.9.9`);
    assert.equal(git(actionRepo, 'rev-parse', 'HEAD'), actionHead);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});

const NODE24_ACTION_MIN_MAJOR = {
  'actions/checkout': 5,
  'actions/setup-node': 5,
  'actions/cache': 6,
  'actions/upload-artifact': 6,
  'actions/download-artifact': 7,
  'actions/deploy-pages': 5,
  'astral-sh/setup-uv': 7,
};

// Peeled commit SHAs verified against upstream tags and action.yml runs.using.
const VERIFIED_ACTION_RELEASES = {
  'actions/checkout': {
    'v4.4.0': { sha: '11d5960a326750d5838078e36cf38b85af677262', node24: false },
    'v5.1.0': { sha: 'fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09', node24: true },
    'v6.1.0': { sha: 'd23441a48e516b6c34aea4fa41551a30e30af803', node24: true },
    'v7.0.1': { sha: '3d3c42e5aac5ba805825da76410c181273ba90b1', node24: true },
  },
  'actions/setup-node': {
    'v4.4.0': { sha: '49933ea5288caeca8642d1e84afbd3f7d6820020', node24: false },
    'v5.0.0': { sha: 'a0853c24544627f65ddf259abe73b1d18a591444', node24: true },
    'v6.5.0': { sha: '249970729cb0ef3589644e2896645e5dc5ba9c38', node24: true },
    'v7.2.0': { sha: '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce', node24: true },
  },
  'actions/cache': {
    'v6.1.0': { sha: '55cc8345863c7cc4c66a329aec7e433d2d1c52a9', node24: true },
  },
  'actions/upload-artifact': {
    'v4.6.2': { sha: 'ea165f8d65b6e75b540449e92b4886f43607fa02', node24: false },
    'v5.0.0': { sha: '330a01c490aca151604b8cf639adc76d48f6c5d4', node24: false },
    'v6.0.0': { sha: 'b7c566a772e6b6bfb58ed0dc250532a479d7789f', node24: true },
    'v7.0.2': { sha: 'cf430e030ddbb5b0abf93d22962f4752f3646cd9', node24: true },
  },
  'actions/download-artifact': {
    'v4.3.0': { sha: 'd3f86a106a0bac45b974a628896c90dbdf5c8093', node24: false },
    'v5.0.0': { sha: '634f93cb2916e3fdff6788551b99b062d0335ce0', node24: false },
    'v6.0.0': { sha: '018cc2cf5baa6db3ef3c5f8a56943fffe632ef53', node24: false },
    'v7.0.0': { sha: '37930b1c2abaa49bbe596cd826c3c89aef350131', node24: true },
    'v8.0.2': { sha: '9000827ccba6bdab643e8b6fd33ac0654aef8333', node24: true },
  },
  'actions/deploy-pages': {
    'v4.0.5': { sha: 'd6db90164ac5ed86f2b6aed7e0febac5b3c0c03e', node24: false },
    'v5.0.0': { sha: 'cd2ce8fcbc39b97be8ca5fce6e763baed58fa128', node24: true },
    'v5.0.1': { sha: '368f82528645a54fb793d4d04e342629a3f51346', node24: true },
  },
  'astral-sh/setup-uv': {
    'v5.4.2': { sha: 'd4b2f3b6ecc6e67c4457f6d3e41ec42d3d0fcb86', node24: false },
    'v6.8.0': { sha: 'd0cc045d04ccac9d8b7881df0226f9e82c39688e', node24: false },
    'v7.6.0': { sha: '37802adc94f370d6bfd71619e3f0bf239e1f3b78', node24: true },
    'v10.4.2': { sha: '36300bab3f61b84e19f32b6bd26b7897f3c7e951', node24: true },
  },
  'Living-Proof-Labs/living-proof-labs.github.io': {
    'v1.2.0': { sha: 'd942a5584df569dfb89e616a67ed9e32c36b64ae', node24: false, composite: true },
    'v2.1.0': { sha: 'acda39833d340edaecb564a704fdf7883b043924', node24: false, composite: true },
    'v2.2.4': { sha: 'e23ae9d6ae9241a333a8a8a06f84fc4997f7692e', node24: true, composite: true },
    'v2.4.2': { sha: '28e3b26caf4690e05a90e909455437ac64a7778e', node24: true, composite: true },
    'v2.4.6': { sha: 'd63892a3d2549c6e33910d9dae64e5a5d989ad8e', node24: true, composite: true },
  },
};

function assertVerifiedPinMatch(file, ownerRepo, sha, tag) {
  const releases = VERIFIED_ACTION_RELEASES[ownerRepo];
  if (!releases) return;
  const bySha = Object.entries(releases).find(([, info]) => info.sha === sha);
  if (bySha) {
    const [actualTag, info] = bySha;
    if (info.node24 === false) {
      assert.fail(`${file}: ${ownerRepo}@${sha} resolves to Node 20 release ${actualTag} (commented # ${tag})`);
    }
    assert.equal(actualTag, tag, `${file}: ${ownerRepo}@${sha} resolves to ${actualTag}, not # ${tag}`);
  }
  const byTag = releases[tag];
  if (byTag) {
    if (byTag.node24 === false) {
      assert.fail(`${file}: ${ownerRepo} ${tag} targets deprecated Node 20`);
    }
    assert.equal(sha, byTag.sha, `${file}: ${ownerRepo} # ${tag} resolves to ${byTag.sha}, not ${sha}`);
  }
}

function validatePinnedUsesInSource(file, source) {
  const doc = YAML.parseDocument(source);
  assert.equal(doc.errors.length, 0, `${file} YAML parse error: ${doc.errors[0]?.message}`);
  const rootMap = doc.contents;
  assert.ok(rootMap && typeof rootMap.get === 'function', `${file} must parse as a YAML mapping`);

  const usesNodes = [];
  const collectStepUses = (stepsSeq) => {
    if (!stepsSeq?.items) return;
    for (const step of stepsSeq.items) {
      const node = step?.get?.('uses', true);
      if (node && typeof node.value === 'string') usesNodes.push(node);
    }
  };
  const jobsMap = rootMap.get('jobs', true);
  if (jobsMap?.items) {
    for (const jobPair of jobsMap.items) {
      const jobNode = jobPair.value;
      const jobUses = jobNode?.get?.('uses', true);
      if (jobUses && typeof jobUses.value === 'string') usesNodes.push(jobUses);
      collectStepUses(jobNode?.get?.('steps', true));
    }
  }
  collectStepUses(rootMap.getIn(['runs', 'steps'], true));

  const found = [];
  for (const node of usesNodes) {
    const uses = node.value;
    if (uses.startsWith('./') || uses.startsWith('$/')) continue;
    const comment = (node.comment ?? '').trim();
    const refMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/([^\s@]+))?@([0-9a-f]{40})$/.exec(uses);
    assert.ok(refMatch, `${file}: ${uses} must be pinned by full 40-hex commit SHA`);
    const [, ownerRepo, subpath = '', sha] = refMatch;
    const tagMatch = /^(v(\d+)\.\d+\.\d+)$/.exec(comment);
    assert.ok(tagMatch, `${file}: ${uses} must carry an exact # vX.Y.Z comment (got ${JSON.stringify(comment)})`);
    const [, tag, majorText] = tagMatch;
    const major = Number(majorText);
    if (Object.hasOwn(NODE24_ACTION_MIN_MAJOR, ownerRepo)) {
      const minMajor = NODE24_ACTION_MIN_MAJOR[ownerRepo];
      assert.ok(
        major >= minMajor,
        `${file}: ${ownerRepo} ${tag} targets deprecated Node 20 (requires v${minMajor}+)`,
      );
    }
    assertVerifiedPinMatch(file, ownerRepo, sha, tag);
    found.push({ file, ownerRepo, subpath, sha, tag, major });
  }
  return found;
}

async function collectRepoRemotePins() {
  const files = [];
  const workflowDir = join(repoRoot, '.github/workflows');
  for (const name of (await readdir(workflowDir)).sort()) {
    if (name.endsWith('.yml') || name.endsWith('.yaml')) {
      files.push(`.github/workflows/${name}`);
    }
  }
  const actionsDir = join(repoRoot, '.github/actions');
  for (const dir of (await readdir(actionsDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!dir.isDirectory()) continue;
    for (const file of ['action.yml', 'action.yaml']) {
      try {
        await readFile(join(actionsDir, dir.name, file), 'utf8');
        files.push(`.github/actions/${dir.name}/${file}`);
        break;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
  const pins = [];
  for (const file of files) {
    const source = await readFile(join(repoRoot, file), 'utf8');
    pins.push(...validatePinnedUsesInSource(file, source));
  }
  return { files, pins };
}

test('all workflows and composite actions pin Node 24 releases with verified SHAs', async () => {
  const { files, pins } = await collectRepoRemotePins();
  assert.ok(files.includes('.github/actions/publish-draft-release/action.yml'));
  assert.ok(files.includes('.github/actions/semantic-release/action.yml'));
  for (const workflow of ['verify.yml', 'release.yml', 'manual.yml', 'semantic-release.yml', 'semantic-release-candidate.yml']) {
    assert.ok(files.includes(`.github/workflows/${workflow}`), `missing ${workflow}`);
  }
  assert.equal(files.includes('.github/workflows/tooling-image.yml'), false, 'tooling-image.yml must be removed');
  const seenActions = new Set(pins.map((p) => p.ownerRepo));
  for (const action of [
    'actions/checkout',
    'actions/setup-node',
    'actions/cache',
    'actions/download-artifact',
    'Living-Proof-Labs/living-proof-labs.github.io',
    'astral-sh/setup-uv',
  ]) {
    assert.ok(seenActions.has(action), `expected to inspect ${action} across workflows and actions`);
  }

  // download-artifact v5+ extracts single-ID downloads directly into download-path, not a named subdirectory.
  const releaseYml = YAML.parse(await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8'));
  const readback = releaseYml.jobs['deploy-docs'].steps.find(
    (s) => s.name === 'Require matching ID and name readback of the exact tar',
  );
  assert.ok(readback, 'deploy-docs must include artifact readback check');
  assert.ok(
    !readback.run.includes('$ID_READBACK/$EXPECTED_NAME'),
    'deploy-docs readback must expect direct artifact.tar extraction under download-artifact v5+',
  );
  assert.match(readback.run, /for path in "\$ID_READBACK" "\$NAME_READBACK"; do/);

  // setup-node v5/v6 enables automatic npm caching by default; keep it disabled in composite actions.
  for (const actionFile of [
    '.github/actions/publish-draft-release/action.yml',
    '.github/actions/semantic-release/action.yml',
  ]) {
    const action = YAML.parse(await readFile(join(repoRoot, actionFile), 'utf8'));
    const setupNode = action.runs.steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
    assert.equal(setupNode.with['package-manager-cache'], false, `${actionFile} must disable package-manager-cache`);
  }
});

test('pin validator rejects Node 20 pins, disguised Node 20 SHAs, and mismatched tag comments', () => {
  const wrapWorkflow = (usesLine) => `name: Test\non: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - ${usesLine}\n`;
  const wrapAction = (usesLine) => `name: Test\nruns:\n  using: composite\n  steps:\n    - ${usesLine}\n`;

  for (const [label, source, pattern] of [
    ['unpinned tag', wrapAction('uses: actions/setup-node@v6.5.0'), /full 40-hex commit SHA/],
    ['missing version comment', wrapWorkflow('uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09'), /exact # vX\.Y\.Z/],
    ['setup-node v4', wrapAction('uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0'), /deprecated Node 20/],
    ['checkout v4', wrapWorkflow('uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0'), /deprecated Node 20/],
    ['upload-artifact v5 (still node20)', wrapWorkflow('uses: actions/upload-artifact@330a01c490aca151604b8cf639adc76d48f6c5d4 # v5.0.0'), /deprecated Node 20/],
    ['download-artifact v6 (still node20)', wrapWorkflow('uses: actions/download-artifact@018cc2cf5baa6db3ef3c5f8a56943fffe632ef53 # v6.0.0'), /deprecated Node 20/],
    ['setup-uv v6 (still node20)', wrapWorkflow('uses: astral-sh/setup-uv@d0cc045d04ccac9d8b7881df0226f9e82c39688e # v6.8.0'), /deprecated Node 20/],
    ['deploy-pages v4', wrapWorkflow('uses: actions/deploy-pages@d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e # v4.0.5'), /deprecated Node 20/],
    ['disguised Node 20 checkout SHA under v5.1.0 comment', wrapWorkflow('uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v5.1.0'), /resolves to Node 20 release v4\.4\.0/],
    ['disguised Node 20 setup-node SHA under v6.5.0 comment', wrapAction('uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v6.5.0'), /resolves to Node 20 release v4\.4\.0/],
    ['mismatched Node 24 tag comment', wrapWorkflow('uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v7.0.1'), /resolves to v5\.1\.0, not # v7\.0\.1/],
    ['bogus SHA for known tag', wrapWorkflow('uses: actions/deploy-pages@0000000000000000000000000000000000000000 # v5.0.1'), /resolves to 368f82528645a54fb793d4d04e342629a3f51346/],
  ]) {
    assert.throws(() => validatePinnedUsesInSource(`fixture/${label}.yml`, source), pattern, label);
  }

  // Ensure run scripts containing "uses:" text do not break AST-based extraction.
  const runScriptWithUsesText = `name: Test\non: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0\n      - run: |\n          echo "uses: actions/checkout@v4"\n`;
  assert.equal(validatePinnedUsesInSource('fixture/run-script.yml', runScriptWithUsesText).length, 1);
});

const skipNetworkPins = process.env.LIVINGPROOF_NETWORK === '1'
  ? false
  : 'set LIVINGPROOF_NETWORK=1';

async function withNetworkRetry(fn, attempts = 3) {
  let lastError;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (i < attempts) await new Promise((resolve) => setTimeout(resolve, 1000 * i));
    }
  }
  throw lastError;
}

test(
  'upstream action SHA pins match their commented tags and do not target Node 20',
  { skip: skipNetworkPins },
  async () => {
    const { pins } = await collectRepoRemotePins();
    const checkedTags = new Map();
    const checkedManifests = new Map();

    for (const pin of pins) {
      const tagKey = `${pin.ownerRepo}@${pin.tag}`;
      if (!checkedTags.has(tagKey)) {
        const peeledSha = await withNetworkRetry(async () => {
          const out = execFileSync(
            'git',
            ['-c', 'credential.helper=', 'ls-remote', '--tags', `https://github.com/${pin.ownerRepo}.git`, `refs/tags/${pin.tag}`, `refs/tags/${pin.tag}^{}`],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim();
          const lines = out.split(/\r?\n/).filter(Boolean);
          const peeled = lines.find((line) => line.endsWith(`\trefs/tags/${pin.tag}^{}`));
          const direct = lines.find((line) => line.endsWith(`\trefs/tags/${pin.tag}`));
          const chosen = peeled ?? direct;
          assert.ok(chosen, `${pin.file}: upstream tag ${pin.tag} not found in ${pin.ownerRepo}`);
          return chosen.split(/\s+/)[0];
        });
        checkedTags.set(tagKey, peeledSha);
      }
      assert.equal(
        pin.sha,
        checkedTags.get(tagKey),
        `${pin.file}: ${pin.ownerRepo}@${pin.sha} does not match upstream ${pin.tag} (${checkedTags.get(tagKey)})`,
      );

      if (pin.subpath.endsWith('.yml') || pin.subpath.endsWith('.yaml')) continue;

      const manifestKey = `${pin.ownerRepo}/${pin.subpath}@${pin.sha}`;
      if (!checkedManifests.has(manifestKey)) {
        const using = await withNetworkRetry(async () => {
          const prefix = `https://raw.githubusercontent.com/${pin.ownerRepo}/${pin.sha}/${pin.subpath ? `${pin.subpath}/` : ''}`;
          let text = '';
          for (const filename of ['action.yml', 'action.yaml']) {
            const response = await fetch(`${prefix}${filename}`);
            if (response.ok) {
              text = await response.text();
              break;
            }
          }
          assert.ok(text, `${pin.file}: could not fetch action manifest for ${manifestKey}`);
          const doc = YAML.parse(text);
          return String(doc?.runs?.using ?? '');
        });
        checkedManifests.set(manifestKey, using);
      }
      const using = checkedManifests.get(manifestKey);
      assert.doesNotMatch(using, /^node(?:12|16|20)$/i, `${pin.file}: ${manifestKey} runs on deprecated ${using}`);
      if (Object.hasOwn(NODE24_ACTION_MIN_MAJOR, pin.ownerRepo)) {
        const nodeMatch = /^node(\d+)$/i.exec(using);
        assert.ok(nodeMatch && Number(nodeMatch[1]) >= 24, `${pin.file}: ${manifestKey} expected node24+, got ${using}`);
      }
    }
  },
);
