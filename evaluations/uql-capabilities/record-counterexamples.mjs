import { counterexampleCatalog, fixture } from './registry.mjs';
import { evaluateCounterexample } from './semantics.mjs';
import { recordPack } from './record-pack.mjs';

recordPack('counterexamples', counterexampleCatalog, {
    output: 'counterexamples.json', defects: counterexampleCatalog.defects,
    expectation: (name, sqliteObserved) => ({
        expected: evaluateCounterexample(name, fixture.rows), sqliteObserved
    })
});
