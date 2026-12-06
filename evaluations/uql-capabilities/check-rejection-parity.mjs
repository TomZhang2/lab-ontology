import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rejectionParityChecks } from './registry.mjs';

const ontology = fileURLToPath(new URL('../../ontology', import.meta.url));
const telora = process.argv[2] ?? 'telora';

function diagnostic(output) {
    try {
        return JSON.parse(output)?.message ?? output;
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return output;
    }
}

function checkExport({ target, rejected, sqlMatches, sqlOmits }) {
    const result = spawnSync(telora, [
        '-C', ontology, 'eval', target, '--with-memory-limit', '2048'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.error) throw result.error;
    assert.equal(result.signal, null, `${target} terminated by ${result.signal}`);

    if (rejected) {
        assert.notEqual(result.status, 0, `${target}: expected compilation to be rejected`);
        const error = diagnostic((result.stderr || result.stdout).trim());
        assert.match(error, rejected, `${target}: unexpected rejection: ${error}`);
        return { error };
    }

    assert.equal(result.status, 0, `${target}: compilation failed: ${(result.stderr || result.stdout).trim()}`);
    const { sql } = JSON.parse(result.stdout);
    assert.equal(typeof sql, 'string', `${target}: expected SQL in the export`);
    if (sqlMatches) assert.match(sql, sqlMatches, `${target}: unexpected SQL: ${sql}`);
    if (sqlOmits) assert.doesNotMatch(sql, sqlOmits, `${target}: unexpected SQL: ${sql}`);
    return { sql };
}

const results = rejectionParityChecks.map(check => {
    const uql = checkExport(check.uql);
    const sqlite = checkExport(check.sqlite);
    return {
        checked: check.id,
        location: check.location,
        sqliteRejected: sqlite.error !== undefined,
        sqliteError: sqlite.error,
        sqliteSql: sqlite.sql,
        uqlAcceptedUnexpectedly: sqlite.error !== undefined && uql.sql !== undefined,
        uqlSql: uql.sql,
        uqlError: uql.error
    };
});

console.log(JSON.stringify(results));
