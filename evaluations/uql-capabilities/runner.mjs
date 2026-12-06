import { matches, validatePack } from './contract.mjs';
import { checkInvariants } from './invariants.mjs';

export async function replay(pack, adapter, options = {}) {
    validatePack(pack);
    const profiles = options.profiles && new Set(options.profiles);
    const selectedRules = new Set(pack.rules.filter(rule =>
        !profiles || profiles.has(rule.profile ?? 'portable')
    ));
    const probesOf = rule => [...rule.prerequisites, rule.composition];
    const selectedProbes = new Set([...selectedRules].flatMap(probesOf));

    const session = await adapter.open(pack.fixture);
    const results = new Map();
    const invariantViolations = [];
    try {
        for (const { name, uql, expected, comparison, profile = 'portable' } of pack.cases) {
            if (!selectedProbes.has(name)) {
                results.set(name, { status: 'skipped', profile });
                continue;
            }
            const violations = options.checkInvariants === false ? [] : checkInvariants({ name, uql }).violations;
            let outcome;
            try {
                const actual = await session.query(uql.sql, uql.bindings);
                outcome = matches(expected, actual, comparison)
                    ? { status: 'passed' } : { status: 'mismatch', expected, actual };
                if (expected.columns.includes(null)) outcome.observedColumns = actual.columns;
            } catch (error) {
                outcome = { status: 'error', message: String(error) };
            }
            if (violations.length) {
                outcome.invariantViolations = violations;
                for (const violation of violations) invariantViolations.push({ probe: name, ...violation });
            }
            results.set(name, outcome);
        }
    } finally {
        await session.close();
    }
    const rules = pack.rules.map(rule => {
        if (!selectedRules.has(rule)) {
            return { name: rule.name, skipped: true, failed: [] };
        }
        return {
            name: rule.name,
            skipped: false,
            failed: probesOf(rule).filter(name => {
                const result = results.get(name);
                return result.status !== 'passed' || result.invariantViolations?.length;
            })
        };
    });
    const executedRules = rules.filter(rule => !rule.skipped);
    const skippedRules = rules.filter(rule => rule.skipped).map(rule => rule.name);
    const invariants = { ok: invariantViolations.length === 0, violations: invariantViolations };
    return {
        executor: adapter.engine ?? 'unspecified',
        passed: executedRules.length > 0 && executedRules.every(rule => !rule.failed.length) && invariants.ok,
        rules,
        skippedRules,
        invariants,
        results: Object.fromEntries(results)
    };
}
