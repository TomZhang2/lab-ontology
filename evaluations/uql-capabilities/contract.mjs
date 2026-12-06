import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

export const PROFILES = ['portable', 'onequery_native'];
export const STAGES = ['ast_lowering', 'dialect_rewrite', 'engine_primitive'];
export const SEMANTICS_KINDS = ['executable_model', 'differential_only'];

const scalar = value => value === null || ['string', 'boolean'].includes(typeof value)
    || (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));

function validateResultShape(result, label, allowAnonymous = false) {
    assert.ok(result && Array.isArray(result.columns) && Array.isArray(result.rows), label);
    const { columns, rows } = result;
    assert.ok(columns.length && columns.every(col => typeof col === 'string' || (allowAnonymous && col === null)), label);
    assert.ok(rows.every(row => Array.isArray(row) && row.length === columns.length && row.every(scalar)), label);
}

export function validatePack(pack) {
    assert.ok(pack && typeof pack === 'object', 'Invalid pack');
    assert.ok([1, 2, 3, 4].includes(pack.version), 'Unknown pack version');
    const { fixture, cases, rules } = pack;
    assert.ok(fixture && fixture.create && fixture.insert && Array.isArray(fixture.rows), 'Invalid fixture');
    assert.ok(fixture.rows.every(row => Array.isArray(row) && row.every(scalar)), 'Invalid fixture row');
    assert.ok(Array.isArray(cases) && Array.isArray(rules) && cases.length && rules.length, 'Empty suite');
    const caseByName = new Map();
    for (const c of cases) {
        assert.ok(c && typeof c.name === 'string' && c.name && !caseByName.has(c.name), 'Invalid or duplicate probe');
        caseByName.set(c.name, c);
        assert.ok(pack.version === 1 || ['ordered', 'bag'].includes(c.comparison), c.name);
        if (pack.version >= 3) {
            assert.ok(PROFILES.includes(c.profile), `Invalid profile on probe ${c.name}`);
        }
        assert.ok(
            c.uql && typeof c.uql.sql === 'string' && c.uql.sql.length && Array.isArray(c.uql.bindings) && c.uql.bindings.every(scalar),
            c.name
        );
        validateResultShape(c.expected, c.name, pack.version >= 4);
        if (c.sqliteObserved !== undefined) {
            validateResultShape(c.sqliteObserved, `${c.name}.sqliteObserved`);
        }
    }
    const used = new Set();
    const ruleNames = new Set();
    for (const rule of rules) {
        assert.ok(rule && rule.name && !ruleNames.has(rule.name), 'Missing or duplicate rule');
        assert.ok(Array.isArray(rule.prerequisites), `Invalid prerequisites on rule ${rule.name}`);
        ruleNames.add(rule.name);
        if (pack.version >= 3) {
            assert.ok(STAGES.includes(rule.stage), `Invalid stage on rule ${rule.name}`);
            assert.ok(PROFILES.includes(rule.profile), `Invalid profile on rule ${rule.name}`);
            assert.ok(SEMANTICS_KINDS.includes(rule.semantics), `Invalid semantics on rule ${rule.name}`);
        }
        for (const name of [...rule.prerequisites, rule.composition]) {
            assert.ok(caseByName.has(name), 'Missing probe ' + name);
            if (pack.version >= 3 && rule.profile === 'portable') {
                assert.equal(caseByName.get(name).profile, 'portable',
                    `Portable rule ${rule.name} cannot depend on non-portable probe ${name}`);
            }
            used.add(name);
        }
    }
    assert.deepEqual(used, new Set(caseByName.keys()), 'Unreferenced probes');
}

export function summarizeMatrix(pack) {
    const countBy = (items, keyFn) => {
        const counts = {};
        for (const item of items) {
            const key = keyFn(item);
            counts[key] = (counts[key] ?? 0) + 1;
        }
        return counts;
    };
    return {
        version: pack.version,
        totalProbes: pack.cases.length,
        totalRules: pack.rules.length,
        byProfile: countBy(pack.rules, r => r.profile ?? 'portable'),
        byStage: countBy(pack.rules, r => r.stage ?? 'dialect_rewrite'),
        bySemantics: countBy(pack.rules, r => r.semantics ?? 'differential_only')
    };
}

export function matches(expected, actual, comparison) {
    if (!Array.isArray(actual?.columns) || actual.columns.length !== expected.columns.length) return false;
    if (!actual.columns.every((name, i) => typeof name === 'string' &&
        (expected.columns[i] === null || expected.columns[i] === name))) return false;
    if (comparison !== 'bag') return isDeepStrictEqual(expected.rows, actual.rows);
    if (!Array.isArray(actual.rows) || !actual.rows.every(row => Array.isArray(row) && row.every(scalar))) return false;
    const keys = rows => rows.map(row => JSON.stringify(row)).sort();
    return isDeepStrictEqual(keys(expected.rows), keys(actual.rows));
}
