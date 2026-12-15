// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SHA = 'a'.repeat(40);
const INDEX_DIGEST = `sha256:${'1'.repeat(64)}`;
const AMD64_DIGEST = `sha256:${'2'.repeat(64)}`;
const ARM64_DIGEST = `sha256:${'3'.repeat(64)}`;

function setupPublishFixture({ draft = 'true', uploadFails = false, viewFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tooling-publish-test-'));
  const binDir = join(dir, 'bin');
  const workDir = join(dir, 'work');
  const logFile = join(dir, 'calls.log');
  const summaryFile = join(dir, 'step-summary.md');

  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(workDir, 'tools/tooling'), { recursive: true });
  mkdirSync(join(workDir, 'tooling-candidate'), { recursive: true });
  writeFileSync(logFile, '');
  writeFileSync(summaryFile, '');

  copyFileSync(join(ROOT, 'tools/tooling/publish.sh'), join(workDir, 'tools/tooling/publish.sh'));
  copyFileSync(join(ROOT, 'tools/tooling/record-index.mjs'), join(workDir, 'tools/tooling/record-index.mjs'));

  for (const arch of ['amd64', 'arm64']) {
    const tarGz = gzipSync(Buffer.from(`mock-image-${arch}\n`));
    const archiveName = `${arch}.tar.gz`;
    writeFileSync(join(workDir, 'tooling-candidate', archiveName), tarGz);
    const sum = createHash('sha256').update(tarGz).digest('hex');
    writeFileSync(join(workDir, 'tooling-candidate', `${arch}.sha256`), `${sum}  ${archiveName}\n`);
  }

  const ghScript = `#!/usr/bin/env bash
set -euo pipefail
printf 'gh %s\\n' "$*" >> ${JSON.stringify(logFile)}
if [[ "$1" == "release" && "$2" == "view" ]]; then
  if [[ ${JSON.stringify(viewFails ? '1' : '0')} == "1" ]]; then
    echo "release not found" >&2
    exit 1
  fi
  printf '%s\\n' ${JSON.stringify(draft)}
  exit 0
fi
if [[ "$1" == "release" && "$2" == "upload" ]]; then
  if [[ ${JSON.stringify(uploadFails ? '1' : '0')} == "1" ]]; then
    echo "HTTP 422: Cannot upload assets to an immutable release." >&2
    exit 1
  fi
  exit 0
fi
if [[ "$1" == "release" && "$2" == "edit" ]]; then
  exit 0
fi
echo "Unexpected gh invocation: $*" >&2
exit 1
`;
  writeFileSync(join(binDir, 'gh'), ghScript);
  chmodSync(join(binDir, 'gh'), 0o755);

  const indexManifest = JSON.stringify({
    digest: INDEX_DIGEST,
    manifests: [
      { platform: { os: 'linux', architecture: 'amd64' }, digest: AMD64_DIGEST },
      { platform: { os: 'linux', architecture: 'arm64' }, digest: ARM64_DIGEST },
    ],
  });
  const amd64Manifest = JSON.stringify({ digest: AMD64_DIGEST });
  const arm64Manifest = JSON.stringify({ digest: ARM64_DIGEST });

  const dockerScript = `#!/usr/bin/env bash
set -euo pipefail
printf 'docker %s\\n' "$*" >> ${JSON.stringify(logFile)}
case "$1" in
  login)
    cat >/dev/null
    exit 0
    ;;
  logout)
    exit 0
    ;;
  manifest)
    if [[ "$2" == "inspect" ]]; then
      echo "manifest unknown" >&2
      exit 1
    fi
    exit 0
    ;;
  load)
    cat >/dev/null
    exit 0
    ;;
  image)
    if [[ "$2" == "inspect" ]]; then
      fmt="$4"
      ref="$5"
      if [[ "$fmt" == "{{.Architecture}}" ]]; then
        if [[ "$ref" == *"-amd64" ]]; then
          echo "amd64"
        else
          echo "arm64"
        fi
        exit 0
      fi
      if [[ "$fmt" == *org.opencontainers.image.revision* ]]; then
        echo ${JSON.stringify(SHA)}
        exit 0
      fi
    fi
    exit 0
    ;;
  tag|push)
    exit 0
    ;;
  buildx)
    if [[ "$2" == "imagetools" && "$3" == "inspect" ]]; then
      ref="$4"
      if [[ "$ref" == *"-amd64" ]]; then
        printf '%s\\n' ${JSON.stringify(amd64Manifest)}
      elif [[ "$ref" == *"-arm64" ]]; then
        printf '%s\\n' ${JSON.stringify(arm64Manifest)}
      else
        printf '%s\\n' ${JSON.stringify(indexManifest)}
      fi
      exit 0
    fi
    ;;
esac
echo "Unexpected docker invocation: $*" >&2
exit 1
`;
  writeFileSync(join(binDir, 'docker'), dockerScript);
  chmodSync(join(binDir, 'docker'), 0o755);

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    GH_TOKEN: 'ghs_fixtureToken0001',
    GITHUB_REPOSITORY: 'Living-Proof-Labs/release-action',
    GITHUB_SHA: SHA,
    GITHUB_ACTOR: 'antigravity-living-proof-labs[bot]',
    RELEASE_TAG: 'v1.5.5',
    GITHUB_STEP_SUMMARY: summaryFile,
  };

  return { dir, workDir, logFile, summaryFile, env };
}

test('publish.sh refuses non-draft releases, invalid draft state, and lookup failures before docker calls', () => {
  for (const opts of [
    { draft: 'false', pattern: /Expected an unpublished draft release: v1\.5\.5/ },
    { draft: 'null', pattern: /Expected an unpublished draft release: v1\.5\.5/ },
    { viewFails: true, pattern: /release not found/ },
  ]) {
    const fixture = setupPublishFixture(opts);
    try {
      assert.throws(
        () => execFileSync('bash', ['tools/tooling/publish.sh'], {
          cwd: fixture.workDir,
          env: fixture.env,
          encoding: 'utf8',
          stdio: 'pipe',
        }),
        (err) => {
          assert.notEqual(err.status, 0);
          assert.match(err.stderr, opts.pattern);
          return true;
        },
      );
      const calls = readFileSync(fixture.logFile, 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(calls.length, 1);
      assert.match(calls[0], /^gh release view v1\.5\.5 /);
    } finally {
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }
});

test('publish.sh attaches tooling assets to a draft release before finalizing it', () => {
  const fixture = setupPublishFixture({ draft: 'true' });
  try {
    execFileSync('bash', ['tools/tooling/publish.sh'], {
      cwd: fixture.workDir,
      env: fixture.env,
      encoding: 'utf8',
      stdio: 'pipe',
    });

    const calls = readFileSync(fixture.logFile, 'utf8').trim().split('\n').filter(Boolean);
    const manifestPushIdx = calls.findIndex((line) => line.startsWith('docker manifest push ghcr.io/living-proof-labs/release-action:1.5.5'));
    const uploadIdx = calls.findIndex((line) => line.startsWith('gh release upload v1.5.5 '));
    const editIdx = calls.findIndex((line) => line.startsWith('gh release edit v1.5.5 '));
    assert.ok(manifestPushIdx > 0, 'expected docker manifest push call');
    assert.ok(uploadIdx > manifestPushIdx, 'expected gh release upload after manifest push');
    assert.ok(editIdx > uploadIdx, 'release must only be finalized after asset upload succeeds');
    assert.match(calls[uploadIdx], /artifacts\/tooling-index\.json artifacts\/tooling-image\.json/);
    assert.match(calls[editIdx], /--draft=false/);

    const imageMeta = JSON.parse(readFileSync(join(fixture.workDir, 'artifacts/tooling-image.json'), 'utf8'));
    assert.equal(imageMeta.image, 'ghcr.io/living-proof-labs/release-action');
    assert.equal(imageMeta.tag, '1.5.5');
    assert.equal(imageMeta.revision, SHA);
    assert.equal(imageMeta.digest, INDEX_DIGEST);
    assert.deepEqual(imageMeta.children, { amd64: AMD64_DIGEST, arm64: ARM64_DIGEST });

    const summary = JSON.parse(readFileSync(fixture.summaryFile, 'utf8'));
    assert.deepEqual(summary, imageMeta);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('publish.sh does not finalize draft release when asset upload fails', () => {
  const fixture = setupPublishFixture({ draft: 'true', uploadFails: true });
  try {
    assert.throws(
      () => execFileSync('bash', ['tools/tooling/publish.sh'], {
        cwd: fixture.workDir,
        env: fixture.env,
        encoding: 'utf8',
        stdio: 'pipe',
      }),
      (err) => {
        assert.notEqual(err.status, 0);
        assert.match(err.stderr, /HTTP 422/);
        return true;
      },
    );
    const calls = readFileSync(fixture.logFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(calls.some((line) => line.startsWith('gh release edit ')), false);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
