import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { matches, summarizeMatrix, validatePack } from './contract.mjs';
import { checkInvariants, hasDisjunctiveExistsCorrelation } from './invariants.mjs';
import { buildAuditMatrix, compileRegistry, counterexampleCatalog } from './registry.mjs';
import { replay } from './runner.mjs';
import { checkSemantics } from './semantics.mjs';
import * as sqlite from './sqlite.mjs';
import * as sqliteUqlShim from './sqlite-uql-shim.mjs';

const load = name => JSON.parse(readFileSync(new URL(name, import.meta.url)));
const pack = load('capabilities.json');
const counterexamples = load('counterexamples.json');

test('portable capability pack replays on pure sqlite without shims', async () => {
    const portableReport = await replay(pack, sqlite, { profiles: ['portable'] });
    assert.equal(portableReport.passed, true);
    assert.deepEqual(
        portableReport.skippedRules,
        ['null_safe_group_alignment', 'joined_groups_ranked_ratio', 'temporal_restatement_bindings', 'checked_parse_unsigned_text']
    );
    assert.equal(portableReport.invariants.ok, true);
    assert.equal((await replay(load('filtered-count.json'), sqlite)).passed, true);
});

test('full capability pack replays on explicit sqlite-uql-shim adapter without Telora', async () => {
    const report = await replay(pack, sqliteUqlShim);
    assert.equal(report.passed, true);
    assert.deepEqual(report.skippedRules, []);
    assert.equal(report.invariants.ok, true);
});

test('verification matrix and audit registry summarize 8 domains and 17 executable rules', () => {
    assert.deepEqual(summarizeMatrix(pack), {
        version: 4,
        totalProbes: 24,
        totalRules: 17,
        byProfile: { portable: 13, onequery_native: 4 },
        byStage: { dialect_rewrite: 6, ast_lowering: 4, engine_primitive: 7 },
        bySemantics: { executable_model: 17 }
    });

    const audit = buildAuditMatrix();
    assert.deepEqual(audit.totals, {
        domains: 8,
        capabilityProbes: 24,
        capabilityRules: 17,
        executableSemanticRules: 17,
        counterexampleDefects: 6,
        rejectionParityChecks: 1,
        totalDefects: 7
    });
});

test('registry requires a model for executable rules', () => {
    const rule = { stage: 'ast_lowering', sqlite: 'reference', uql: 'candidate' };
    const suite = {
        id: 'missing_model',
        capabilities: { prerequisite: {}, composition: { rule } }
    };
    assert.throws(() => compileRegistry([suite]), /Missing model for capability probe: composition/);

    const counterexampleSuite = {
        id: 'missing_counterexample_model',
        counterexamples: [{ id: 'defect', probes: { composition: { rule } } }]
    };
    assert.throws(() => compileRegistry([counterexampleSuite]), /Missing model for counterexample probe: composition/);
});

test('bag comparison preserves multiplicity, column order and value types', () => {
    const result = rows => ({ columns: ['x'], rows });
    const expected = result([[1], [1], [null]]);
    assert.ok(matches(expected, result([[null], [1], [1]]), 'bag'));
    assert.ok(!matches(expected, result([[null], [1], [1]]), 'ordered'));
    assert.ok(!matches(expected, result([[null], [null], [1]]), 'bag'));
    assert.ok(!matches(expected, result([['1'], [1], [null]]), 'bag'));
    assert.ok(!matches(expected, { ...expected, columns: ['y'] }, 'bag'));
});

test('dangling capability references and portable profile leaks fail validation', () => {
    const invalid = structuredClone(pack);
    invalid.rules[0].prerequisites.push('missing');
    assert.throws(() => validatePack(invalid), /Missing probe/);

    const leaky = structuredClone(pack);
    leaky.rules[0].prerequisites.push('joined_groups_null_key');
    assert.throws(() => validatePack(leaky), /cannot depend on non-portable probe/);
});

test('changing only aggregate ELSE localizes a semantic regression', async () => {
    const changed = structuredClone(pack);
    const query = changed.cases.find(c => c.name === 'filtered_count').uql;
    query.sql = query.sql.replace('ELSE NULL END', 'ELSE 0 END');
    const report = await replay(changed, sqlite, { profiles: ['portable'] });
    assert.deepEqual(report.rules.flatMap(r => r.failed), ['filtered_count']);
    assert.equal(report.results.filtered_count.status, 'mismatch');
});

test('driver failure is reported per query and the session is closed', async () => {
    let closed = false;
    const report = await replay(pack, { open: async () => ({
        async query() { throw Error('prepare failed'); },
        async close() { closed = true; }
    }) });
    assert.ok(closed);
    assert.equal(report.passed, false);
    assert.equal(report.results.binding_occurrences.status, 'error');
});

test('independent semantics rejects a shared error on a single matching NULL and checks completeness', () => {
    const fixture = { ...pack.fixture, rows: [[1, 1, 7]] };
    const sql = 'SELECT count(CASE WHEN flag = 1 THEN id END) AS matched, count(id) AS total FROM probe_events';
    const wrong = { sql, bindings: [] };
    const binding = pack.cases.find(c => c.name === 'binding_occurrences');
    const probes = [
        { name: 'filtered_count', sqlite: wrong, uql: wrong },
        { name: binding.name, sqlite: { sql: 'SELECT 7 AS first, 1 AS second, 7 AS again FROM probe_events', bindings: [] } }
    ];
    const db = sqlite.open({ ...fixture, rows: [[1, 1, null]] });
    try {
        const [probe] = probes;
        assert.deepEqual(db.query(probe.sqlite.sql, []), db.query(probe.uql.sql, []));
    } finally {
        db.close();
    }
    assert.throws(() => checkSemantics(probes, fixture, { requireAllModels: false }), /filtered_count \/ flag=1,v=null/);
    assert.throws(() => checkSemantics(probes, fixture, { requireAllModels: true }), /Missing modeled probe/);
});

test('invariants allow inner-table OR and inner-JOIN OR while catching outer-correlated OR', () => {
    const innerLocalOr = {
        name: 'inner_local_or',
        uql: {
            sql: 'SELECT e.id FROM probe_events AS e WHERE EXISTS (SELECT 1 FROM probe_events AS p WHERE p.id = e.id AND (p.flag = 1 OR p.flag = 2))',
            bindings: []
        }
    };
    assert.equal(hasDisjunctiveExistsCorrelation(innerLocalOr.uql.sql), false);
    assert.equal(checkInvariants(innerLocalOr).ok, true);

    const parenthesizedOuterAndInnerOr = 'SELECT e.id FROM probe_events AS e WHERE EXISTS (SELECT 1 FROM probe_events AS p WHERE (p.id = e.id AND (p.flag = 1 OR p.flag = 2)))';
    assert.equal(hasDisjunctiveExistsCorrelation(parenthesizedOuterAndInnerOr), false);

    const linkCase = pack.cases.find(c => c.name === 'exists_link_alternatives');
    assert.equal(hasDisjunctiveExistsCorrelation(linkCase.uql.sql), false);
    assert.equal(checkInvariants(linkCase).ok, true);

    const outerOr = 'SELECT e.id FROM probe_events AS e WHERE EXISTS (SELECT 1 FROM probe_events AS p WHERE p.id = e.id AND p.flag = 1 OR p.flag = 2)';
    assert.equal(hasDisjunctiveExistsCorrelation(outerOr), true);

    const nestedOuterOr = 'SELECT e.id FROM probe_events AS e WHERE EXISTS (SELECT 1 FROM probe_events AS p WHERE p.flag = 1 OR EXISTS (SELECT 1 FROM probe_events AS q WHERE q.id = e.id))';
    assert.equal(hasDisjunctiveExistsCorrelation(nestedOuterOr), true);

    const deepNestedOuterOr = 'SELECT e.id FROM probe_events AS e WHERE EXISTS (SELECT 1 FROM probe_events AS p WHERE p.flag = 1 OR EXISTS (SELECT 1 FROM probe_events AS q WHERE EXISTS (SELECT 1 FROM probe_events AS r WHERE r.id = e.id)))';
    assert.equal(hasDisjunctiveExistsCorrelation(deepNestedOuterOr), true);

    const nestedInnerOnly = 'SELECT e.id FROM probe_events AS e WHERE EXISTS (SELECT 1 FROM probe_events AS p WHERE p.id = e.id AND (p.flag = 1 OR EXISTS (SELECT 1 FROM probe_events AS q WHERE q.id = p.id)))';
    assert.equal(hasDisjunctiveExistsCorrelation(nestedInnerOnly), false);

    const validOuterOr = {
        name: 'outer_or',
        uql: {
            sql: 'SELECT `e`.`id` FROM `probe_events` AS `e` WHERE (EXISTS (SELECT 1 FROM `probe_events` AS `p` WHERE `e`.`id` = `p`.`id` AND `p`.`flag` = ?) OR EXISTS (SELECT 1 FROM `probe_events` AS `p` WHERE `e`.`flag` = `p`.`id` AND `p`.`flag` = ?))',
            bindings: [1, 1]
        }
    };
    assert.equal(checkInvariants(validOuterOr).ok, true);

    const broken = {
        name: 'broken',
        uql: { sql: 'SELECT ? FROM `probe_events` WHERE `flag` = \'?\'', bindings: [1, 2] }
    };
    const check = checkInvariants(broken);
    assert.equal(check.ok, false);
    assert.equal(check.violations[0].invariant, 'placeholder_conservation');
});

test('counterexamples pack validates and replays portable profile on pure sqlite', async () => {
    validatePack(counterexamples);
    const report = await replay(counterexamples, sqlite, { profiles: ['portable'] });
    assert.equal(report.passed, false);
    assert.deepEqual(report.skippedRules, ['joined_group_count_alias', 'utc_days_ago_null_days']);
    assert.equal(report.results.group_count_direct.status, 'mismatch');
    assert.match(report.results.selected_group_count.message, /no such column/);
    assert.match(report.results.selected_set_count.message, /no such column/);
    assert.deepEqual(
        report.rules.find(r => r.name === 'peer_exchange_correlation').failed,
        ['exists_peer_exchange']
    );
});

test('counterexamples replay on sqlite-uql-shim matches declarative suite assertions', async () => {
    const report = await replay(counterexamples, sqliteUqlShim);
    assert.equal(report.passed, false);
    assert.deepEqual(report.skippedRules, []);
    assert.equal(report.invariants.ok, false);

    assert.equal(report.executor, 'sqlite-uql-shim');
    const casesByName = new Map(counterexamples.cases.map(c => [c.name, c]));
    assert.equal(casesByName.size, counterexampleCatalog.assertions.size);

    for (const [name, spec] of counterexampleCatalog.assertions) {
        const result = report.results[name];
        const recorded = casesByName.get(name);
        assert.equal(result.status, spec.uqlStatus, name);
        if (spec.errorPattern) {
            assert.match(result.message, spec.errorPattern, name);
        }
        if (spec.uqlActualColumns) {
            assert.deepEqual(result.actual.columns, spec.uqlActualColumns, name);
        }
        if (spec.uqlActualRows) {
            assert.deepEqual(result.actual.rows, spec.uqlActualRows, name);
        }
        if (spec.invariantViolation) {
            assert.ok(
                result.invariantViolations?.some(v => v.invariant === spec.invariantViolation),
                `${name} missing invariant ${spec.invariantViolation}`
            );
            const owningRule = counterexamples.rules.find(
                r => r.composition === name || r.prerequisites.includes(name)
            );
            assert.ok(report.rules.find(r => r.name === owningRule.name).failed.includes(name), name);
        }
        if (spec.sqliteDivergesFromContract) {
            assert.equal(matches(recorded.expected, recorded.sqliteObserved, recorded.comparison), false, name);
            if (spec.sqliteExpectedRows) {
                assert.deepEqual(recorded.sqliteObserved.rows, spec.sqliteExpectedRows, name);
            }
            if (spec.sqliteExpectedColumns) {
                assert.deepEqual(recorded.sqliteObserved.columns, spec.sqliteExpectedColumns, name);
            }
        } else {
            assert.equal(matches(recorded.expected, recorded.sqliteObserved, recorded.comparison), true, name);
        }
    }
});

test('onequery_native profile executes portable prerequisites of selected rules and fails on mismatch', async () => {
    const mutated = structuredClone(pack);
    mutated.rules.find(r => r.name === 'null_safe_group_alignment').prerequisites.push('count_nonnull');
    mutated.cases.find(c => c.name === 'joined_groups_null_key').expected.rows.push([999, 999]);
    validatePack(mutated);

    const report = await replay(mutated, sqliteUqlShim, { profiles: ['onequery_native'] });
    assert.equal(report.passed, false);
    assert.equal(report.results.count_nonnull.status, 'passed');
    assert.equal(report.results.joined_groups_null_key.status, 'mismatch');
    assert.deepEqual(
        report.rules.find(r => r.name === 'null_safe_group_alignment'),
        { name: 'null_safe_group_alignment', skipped: false, failed: ['joined_groups_null_key'] }
    );
    assert.ok(report.skippedRules.includes('filtered_count'));
    assert.equal(report.skippedRules.includes('null_safe_group_alignment'), false);
});

test('anonymous projection preserves arity, named column and row values', async () => {
    const result = await replay(pack, sqlite);
    const probe = result.results.partition_unaliased_expr_alias;
    assert.equal(probe.status, 'passed');
    assert.equal(probe.observedColumns.length, 2);
    const expected = { columns: ['flag', null], rows: [[1, 2]] };
    assert.ok(matches(expected, { columns: ['flag', 'engine_label'], rows: [[1, 2]] }, 'ordered'));
    for (const columns of [['wrong', 'flag'], ['flag'], ['flag', 'x', 'y']]) {
        assert.equal(matches(expected, { columns, rows: [[1, 2]] }, 'ordered'), false);
    }
    assert.equal(matches(expected, { columns: ['flag', 'x'], rows: [[2, 1]] }, 'ordered'), false);
});

test('UQL metric projections preserve fractions, invalid baselines and positional bindings', () => {
    const probe = sqliteUqlShim.open({
        create: 'CREATE TABLE metrics(a INTEGER, b INTEGER)',
        insert: 'INSERT INTO metrics VALUES (?, ?)',
        rows: [[1,2],[1,0],[1,-2],[1,null],[null,2]]
    });
    try {
        const result = probe.query(`SELECT CAST(a AS DOUBLE) / NULLIF(CAST(b AS DOUBLE),0),
            a-b, CASE WHEN CAST(b AS DOUBLE)>0 THEN
                (CAST(a AS DOUBLE)-CAST(b AS DOUBLE))/CAST(b AS DOUBLE) END
            FROM metrics ORDER BY rowid`, []);
        assert.deepEqual(result.rows, [[0.5,-1,-0.5],[null,1,null],[-0.5,3,null],
            [null,null,null],[null,null,null]]);
        assert.deepEqual(probe.query('SELECT CASE WHEN ? > 0 THEN (CAST(? AS DOUBLE)-?)/? END',
            [4,5,4,4]).rows, [[0.25]]);
    } finally {probe.close();}
});
