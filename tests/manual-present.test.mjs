// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
  const releaseYml = readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.match(releaseYml, /^  deploy-docs:/m, 'missing deploy-docs job in release.yml');
});
