import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);

// A local reference, or a full commit SHA with its version as a comment.
const PINNED = /^(\.\/\S+|[^\s@]+@[0-9a-f]{40} # v\d+\.\d+\.\d+)$/;

describe('workflows', () => {
  test('pin every third-party action by commit SHA', () => {
    const references = readdirSync(WORKFLOWS)
      .filter((file) => /\.ya?ml$/.test(file))
      .flatMap((file) =>
        [...readFileSync(new URL(file, WORKFLOWS), 'utf8').matchAll(/^[ \t]*(?:- +)?uses:[ \t]*(.*?)\s*$/gm)].map(
          (match) => ({ file, reference: match[1] }),
        ),
      );

    assert.ok(references.length > 0, 'no uses: lines found');
    for (const { file, reference } of references) {
      assert.match(reference, PINNED, `${file}: ${reference}`);
    }
  });
});
