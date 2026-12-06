import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-rejection-parity.mjs', import.meta.url));

test('the rejection check fails when the compiler accepts the invalid export', t => {
    const directory = mkdtempSync(join(tmpdir(), 'uql-rejection-'));
    t.after(() => rmSync(directory, { recursive: true }));
    const compiler = join(directory, 'telora');
    writeFileSync(compiler, '#!/bin/sh\nprintf \'%s\\n\' \'{"sql":"SELECT id LIMIT 1"}\'\n', { mode: 0o700 });

    const result = spawnSync(process.execPath, [script, compiler], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /empty_order_selection_sqlite: expected compilation to be rejected/);
});
