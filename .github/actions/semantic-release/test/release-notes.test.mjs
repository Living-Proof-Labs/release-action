// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { generateNotes } from '../release-notes.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('release notes list a merged PR once even when intermediate branch commits are in history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-dedup-'));
  try {
    git(dir, 'init', '-b', 'main');
    git(dir, 'config', 'user.name', 'Test User');
    git(dir, 'config', 'user.email', 'test@example.com');

    writeFileSync(join(dir, 'README.md'), 'init\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-m', 'chore: initial');
    git(dir, 'tag', 'v1.0.0');
    const lastHead = git(dir, 'rev-parse', 'HEAD');

    // Feature branch with intermediate commits
    git(dir, 'checkout', '-b', 'feat/pr-30');
    writeFileSync(join(dir, 'a.txt'), '1\n');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-m', 'fix: intermediate step one');
    const branchCommit1 = git(dir, 'rev-parse', 'HEAD');

    writeFileSync(join(dir, 'a.txt'), '2\n');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-m', 'fix: intermediate step two');
    const branchCommit2 = git(dir, 'rev-parse', 'HEAD');

    // Merge into main with a conventional-commit squash/merge-queue title
    git(dir, 'checkout', 'main');
    git(dir, 'merge', '--no-ff', 'feat/pr-30', '-m', 'fix: handle edge case (#30)');
    const nextHead = git(dir, 'rev-parse', 'HEAD');

    const commits = [
      { hash: nextHead, message: 'fix: handle edge case (#30)' },
      { hash: branchCommit2, message: 'fix: intermediate step two' },
      { hash: branchCommit1, message: 'fix: intermediate step one' },
    ];

    const notes = await generateNotes(
      {
        preset: 'conventionalcommits',
        presetConfig: { types: [{ type: 'fix', section: 'fix', hidden: false }] },
      },
      {
        cwd: dir,
        commits,
        lastRelease: { version: '1.0.0', gitTag: 'v1.0.0', gitHead: lastHead },
        nextRelease: { version: '1.0.1', gitTag: 'v1.0.1', gitHead: nextHead },
        options: { repositoryUrl: 'https://github.com/Living-Proof-Labs/example' },
        logger: { log() {}, error() {} },
      },
    );

    assert.match(notes, /handle edge case/);
    assert.match(notes, /#30/);
    assert.doesNotMatch(notes, /intermediate step one/);
    assert.doesNotMatch(notes, /intermediate step two/);
    const bulletLines = notes.split('\n').filter((line) => line.startsWith('* '));
    assert.equal(bulletLines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
