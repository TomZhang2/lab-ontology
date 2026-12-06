import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validatePack } from './contract.mjs';
import { fixture } from './registry.mjs';
import { open } from './sqlite.mjs';

export function recordPack(target, catalog, { output, defects, verify, expectation }) {
    const ontology = fileURLToPath(new URL('../../ontology', import.meta.url));
    const probes = JSON.parse(execFileSync(process.argv[2] ?? 'telora', [
        '-C', ontology, 'eval', '@test/capability_probes:' + target, '--with-memory-limit', '2048'
    ], { encoding: 'utf8' }));
    verify?.(probes, fixture);
    const db = open(fixture);
    try {
        const cases = probes.map(({ name, sqlite, uql }) => {
            const observed = db.query(sqlite.sql, sqlite.bindings, true);
            return {
                name, profile: catalog.profiles[name], comparison: catalog.comparisons[name], uql,
                ...expectation(name, observed, fixture.rows)
            };
        });
        const pack = { version: 4, fixture, defects, cases, rules: catalog.rules };
        validatePack(pack);
        writeFileSync(process.argv[3] ?? output, JSON.stringify(pack, null, 2) + '\n');
    } finally {
        db.close();
    }
}
