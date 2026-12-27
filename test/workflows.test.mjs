import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);

// A local reference, or a major version tag, so that updates apply as released.
const ALLOWED = /^(\.\/\S+|[^\s@]+@v\d+)$/;

describe('workflows', () => {
  test('use every third-party action by its major version tag', () => {
    const references = readdirSync(WORKFLOWS)
      .filter((file) => /\.ya?ml$/.test(file))
      .flatMap((file) =>
        [...readFileSync(new URL(file, WORKFLOWS), 'utf8').matchAll(/^[ \t]*(?:- +)?uses:[ \t]*(.*?)\s*$/gm)].map(
          (match) => ({ file, reference: match[1] }),
        ),
      );

    assert.ok(references.length > 0, 'no uses: lines found');
    for (const { file, reference } of references) {
      assert.match(reference, ALLOWED, `${file}: ${reference}`);
    }
  });
});
