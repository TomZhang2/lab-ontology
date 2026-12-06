import assert from 'node:assert/strict';
import { matches } from './contract.mjs';
import { allWitnesses, capabilityCatalog, counterexampleCatalog } from './registry.mjs';
import { open } from './sqlite.mjs';

export function evaluateCounterexample(name, rows) {
    const evaluator = counterexampleCatalog.models.get(name);
    if (!evaluator) throw new Error('Unknown counterexample model: ' + name);
    return evaluator(rows);
}

export function checkSemantics(probes, fixture, options = {}) {
    const models = capabilityCatalog.models;
    if (options.requireAllModels !== false) {
        for (const name of models.keys()) {
            assert.ok(probes.some(probe => probe.name === name), 'Missing modeled probe ' + name);
        }
    }
    for (const scenario of [{ name: 'exported fixture', rows: fixture.rows }, ...allWitnesses]) {
        const db = open({ ...fixture, rows: scenario.rows });
        try {
            for (const { name, sqlite } of probes) {
                const evaluate = models.get(name);
                if (!evaluate) continue;
                const expected = evaluate(scenario.rows);
                const actual = db.query(sqlite.sql, sqlite.bindings, true);
                const comparison = capabilityCatalog.comparisons[name] ?? 'ordered';
                assert.ok(
                    matches(expected, actual, comparison),
                    `${name} / ${scenario.name}: expected ${JSON.stringify(expected)}, SQLite returned ${JSON.stringify(actual)}`
                );
            }
        } finally {
            db.close();
        }
    }
}
