import assert from 'node:assert/strict';
import { capabilityCatalog } from './registry.mjs';
import { checkInvariants } from './invariants.mjs';
import { checkSemantics } from './semantics.mjs';
import { recordPack } from './record-pack.mjs';

recordPack('probes', capabilityCatalog, {
    output: 'capabilities.json',
    verify(probes, fixture) {
        checkSemantics(probes, fixture);
        for (const probe of probes) {
            const check = checkInvariants(probe);
            assert.ok(check.ok, `Invariant failed for ${probe.name}: ${JSON.stringify(check.violations)}`);
        }
    },
    expectation(name, observed, rows) {
        const model = capabilityCatalog.models.get(name);
        return { expected: { columns: model ? model(rows).columns : observed.columns, rows: observed.rows } };
    }
});
