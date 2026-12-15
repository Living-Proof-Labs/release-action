// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { generateNotes as baseGenerateNotes } from '@semantic-release/release-notes-generator';

export function firstParentHashes(cwd, lastHead, nextHead) {
  const head = nextHead || 'HEAD';
  const range = lastHead ? `${lastHead}..${head}` : head;
  try {
    const out = execFileSync('git', ['rev-list', '--first-parent', range], {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Set(out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  } catch {
    return null;
  }
}

export function filterFirstParentCommits(commits, cwd, lastHead, nextHead) {
  if (!Array.isArray(commits) || commits.length === 0) {
    return commits;
  }
  const allowed = firstParentHashes(cwd, lastHead, nextHead);
  if (!allowed) {
    return commits;
  }
  const filtered = commits.filter((commit) => {
    const hash = commit?.hash || commit?.commit?.long;
    return hash ? allowed.has(hash) : true;
  });
  return filtered.length > 0 ? filtered : commits;
}

export async function generateNotes(pluginConfig, context) {
  const commits = filterFirstParentCommits(
    context?.commits,
    context?.cwd,
    context?.lastRelease?.gitHead,
    context?.nextRelease?.gitHead,
  );
  return baseGenerateNotes(pluginConfig, { ...context, commits });
}
