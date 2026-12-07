// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, globSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const STABLE_TAG = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const REPO_PATTERN = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const GLOB_CHARS = /[*?[]/;

export function validateTag(tag) {
  if (typeof tag !== 'string' || !STABLE_TAG.test(tag)) {
    throw new Error(`Expected a stable version tag (vX.Y.Z), got: ${String(tag)}`);
  }
  return tag;
}

export function validateRepository(repository) {
  if (typeof repository !== 'string' || !REPO_PATTERN.test(repository) || ['.', '..'].includes(repository.split('/')[1])) {
    throw new Error(`Expected repository in owner/repo format, got: ${String(repository)}`);
  }
  return repository;
}

export function parseBoolean(value, name) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`Expected ${name} to be "true" or "false", got: ${String(value)}`);
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function resolveAssets(assetsInput, cwd = process.cwd()) {
  if (typeof assetsInput !== 'string' || !assetsInput.trim()) {
    throw new Error('At least one release asset path or glob pattern is required.');
  }
  const tokens = assetsInput.trim().split(/\s+/);
  const byResolvedPath = new Map();
  const byBasename = new Map();

  for (const token of tokens) {
    let matches;
    if (GLOB_CHARS.test(token)) {
      matches = globSync(token, { cwd })
        .map(match => resolve(cwd, match))
        .filter(filePath => existsSync(filePath) && statSync(filePath).isFile())
        .sort();
      if (matches.length === 0) {
        throw new Error(`Asset pattern matched no files: ${token}`);
      }
    } else {
      const filePath = resolve(cwd, token);
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        throw new Error(`Asset file not found: ${token}`);
      }
      matches = [filePath];
    }

    for (const filePath of matches) {
      if (byResolvedPath.has(filePath)) continue;
      const name = basename(filePath);
      const existing = byBasename.get(name);
      if (existing && existing !== filePath) {
        throw new Error(`Duplicate asset filename "${name}": ${existing} and ${filePath}`);
      }
      byBasename.set(name, filePath);
      byResolvedPath.set(filePath, {
        path: filePath,
        basename: name,
        sha256: sha256File(filePath),
      });
    }
  }

  return [...byResolvedPath.values()];
}

export function defaultGh(args, { token, encoding = 'utf8' } = {}) {
  return execFileSync('gh', args, {
    encoding,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GH_TOKEN: token },
  });
}

export const defaultSleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

// Bounded retry with exponential backoff (1s, 2s, ...), shared by the public
// download check and the strict asset re-download.
export async function withRetries(attemptFn, { sleep = defaultSleep, retries = 3 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await attemptFn();
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await sleep(1000 * (2 ** (attempt - 1)));
      }
    }
  }
  throw lastError;
}

export async function verifyPublicDownloads(assets, baseUrl, {
  fetchImpl = fetch,
  sleep = defaultSleep,
  retries = 3,
} = {}) {
  for (const asset of assets) {
    const url = `${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(asset.basename)}`;
    try {
      await withRetries(async () => {
        const response = await fetchImpl(url, { redirect: 'follow' });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} downloading ${url}`);
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        const actualSha256 = createHash('sha256').update(bytes).digest('hex');
        if (actualSha256 !== asset.sha256) {
          throw new Error(`SHA-256 mismatch for ${asset.basename}: expected ${asset.sha256}, got ${actualSha256}`);
        }
      }, { sleep, retries });
    } catch (error) {
      throw new Error(`Public download verification failed for ${asset.basename}: ${error.message}`);
    }
    console.log(`Verified public download: ${asset.basename} (sha256:${asset.sha256})`);
  }
}

// Read every asset page; never treat a truncated list or a metadata digest as
// verification of the bytes that will become immutable.
async function strictRelease(gh, token, repository, tag, assets, { complete = false, releaseId, sleep = defaultSleep } = {}) {
  const release = JSON.parse(gh(['release', 'view', tag, '--repo', repository,
    '--json', 'apiUrl,isDraft,url,tagName'], { token }));
  const prefix = `https://api.github.com/repos/${repository}/releases/`;
  const id = typeof release.apiUrl === 'string' && release.apiUrl.startsWith(prefix)
    ? release.apiUrl.slice(prefix.length) : '';
  release.databaseId = /^[1-9][0-9]*$/.test(id) ? Number(id) : NaN;
  if (!Number.isSafeInteger(release.databaseId) || release.databaseId <= 0
      || release.tagName !== tag || typeof release.isDraft !== 'boolean'
      || (!release.isDraft && release.url !== `https://github.com/${repository}/releases/tag/${tag}`)
      || (releaseId !== undefined && release.databaseId !== releaseId)) {
    throw new Error('Invalid or changed release identity.');
  }
  const pages = JSON.parse(gh(['api', `repos/${repository}/releases/${release.databaseId}/assets`,
    '--paginate', '--slurp'], { token }));
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
    throw new Error('Invalid release asset list.');
  }
  const expected = new Map(assets.map(asset => [asset.basename, asset]));
  const seen = new Set();
  for (const remote of pages.flat()) {
    const local = expected.get(remote?.name);
    if (!local || seen.has(remote.name)) throw new Error('Unexpected or duplicate release asset.');
    seen.add(remote.name);
    if (remote.state !== 'uploaded' || !Number.isSafeInteger(remote.id) || remote.id <= 0) {
      throw new Error(`Incomplete release asset: ${remote.name}`);
    }
    // Only the download is retried; a SHA-256 mismatch below fails at once.
    const bytes = await withRetries(() => gh(['api', `repos/${repository}/releases/assets/${remote.id}`,
      '-H', 'Accept: application/octet-stream'], { token, encoding: null }), { sleep });
    if (!Buffer.isBuffer(bytes) || createHash('sha256').update(bytes).digest('hex') !== local.sha256) {
      throw new Error(`SHA-256 mismatch for existing asset: ${remote.name}`);
    }
  }
  const missing = assets.filter(asset => !seen.has(asset.basename));
  if ((complete || !release.isDraft) && missing.length) throw new Error('Missing release assets.');
  return { ...release, missing };
}

export async function publishDraftRelease({
  tag,
  assetsInput,
  repository,
  token,
  notesAppendFile = '',
  verifyDownload = 'true',
  assetPolicy = 'clobber',
  cwd = process.cwd(),
  gh = defaultGh,
  fetchImpl = fetch,
  sleep = defaultSleep,
  downloadBaseUrl,
  githubOutputPath = process.env.GITHUB_OUTPUT,
} = {}) {
  validateTag(tag);
  validateRepository(repository);
  if (!['clobber', 'strict'].includes(assetPolicy)) throw new Error('asset-policy must be clobber or strict.');
  const shouldVerify = parseBoolean(verifyDownload, 'verify-download');
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('A GitHub token with contents:write permission is required.');
  }

  const assets = resolveAssets(assetsInput, cwd);

  let appendNotes = '';
  if (typeof notesAppendFile === 'string' && notesAppendFile.trim()) {
    const resolvedNotes = resolve(cwd, notesAppendFile.trim());
    if (!existsSync(resolvedNotes) || !statSync(resolvedNotes).isFile()) {
      throw new Error(`Notes append file not found: ${notesAppendFile}`);
    }
    appendNotes = readFileSync(resolvedNotes, 'utf8').trimEnd();
  }

  const strict = assetPolicy === 'strict';
  const before = strict
    ? await strictRelease(gh, token, repository, tag, assets, { sleep })
    : JSON.parse(gh(['release', 'view', tag, '--repo', repository, '--json', 'isDraft,url'], { token }));
  const alreadyPublished = strict && before.isDraft === false;
  if (!alreadyPublished) {
    if (before?.isDraft !== true) {
      throw new Error(`Expected an unpublished draft release for ${tag}; refusing to modify a non-draft release.`);
    }
    const toUpload = strict ? before.missing : assets;
    if (toUpload.length) {
      gh(['release', 'upload', tag, ...toUpload.map(asset => asset.path), '--repo', repository,
        ...(strict ? [] : ['--clobber'])], { token });
    }
  }

  const editArgs = ['release', 'edit', tag, '--repo', repository, '--draft=false'];
  let tempDir = null;
  try {
    if (!alreadyPublished && appendNotes) {
      const currentBody = gh(['release', 'view', tag, '--repo', repository, '--json', 'body', '--jq', '.body'], { token }).trimEnd();
      const combined = currentBody ? `${currentBody}\n\n${appendNotes}\n` : `${appendNotes}\n`;
      tempDir = mkdtempSync(join(tmpdir(), 'publish-draft-release-'));
      const notesFile = join(tempDir, 'notes.md');
      writeFileSync(notesFile, combined, 'utf8');
      editArgs.push('--notes-file', notesFile);
    }
    if (!alreadyPublished) {
      if (strict) {
        const ready = await strictRelease(gh, token, repository, tag, assets,
          { complete: true, releaseId: before.databaseId, sleep });
        if (!ready.isDraft) throw new Error('Release changed before publication; refusing to edit.');
      }
      gh(editArgs, { token });
    }
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }

  const after = alreadyPublished ? before : strict
    ? await strictRelease(gh, token, repository, tag, assets, { complete: true, releaseId: before.databaseId, sleep })
    : JSON.parse(gh(['release', 'view', tag, '--repo', repository, '--json', 'isDraft,url'], { token }));
  if (after?.isDraft !== false || typeof after?.url !== 'string' || !after.url) {
    throw new Error(`Release ${tag} did not transition to a published release.`);
  }

  if (shouldVerify) {
    const baseUrl = downloadBaseUrl ?? `https://github.com/${repository}/releases/download/${tag}`;
    await verifyPublicDownloads(assets, baseUrl, { fetchImpl, sleep });
  }

  if (githubOutputPath) {
    appendFileSync(githubOutputPath, `release-url=${after.url}\n`, 'utf8');
  }

  return { releaseUrl: after.url, assets };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publishDraftRelease({
    tag: process.env.PUBLISH_TAG,
    assetsInput: process.env.PUBLISH_ASSETS,
    repository: process.env.PUBLISH_REPOSITORY,
    token: process.env.GH_TOKEN,
    notesAppendFile: process.env.PUBLISH_NOTES_APPEND_FILE ?? '',
    verifyDownload: process.env.PUBLISH_VERIFY_DOWNLOAD ?? 'true',
    assetPolicy: process.env.PUBLISH_ASSET_POLICY ?? 'clobber',
  });
}
