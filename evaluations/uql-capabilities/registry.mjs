import assert from 'node:assert/strict';
import { suites } from './suites/index.mjs';

export const fixture = {
    create: 'CREATE TABLE probe_events(id INTEGER PRIMARY KEY, flag INTEGER, v INTEGER)',
    insert: 'INSERT INTO probe_events(id,flag,v) VALUES(?,?,?)',
    rows: [[1, 1, 7], [2, 0, 8], [3, null, 9], [4, 1, null], [5, 4, 8], [6, 1, 7]]
};

function* baseWitnesses() {
    yield { name: 'empty', rows: [] };
    for (const flag of [1, 0, null]) {
        for (const value of [7, null]) {
            yield { name: `flag=${flag},v=${value}`, rows: [[1, flag, value]] };
        }
    }
    yield { name: 'repeated contribution', rows: [[1, 1, 7], [2, 1, 7]] };
}

function registerProbes(catalog, kind, probes) {
    for (const [name, { comparison = 'ordered', profile = 'portable', evaluate, assertion, rule }] of Object.entries(probes)) {
        assert.ok(!(name in catalog.comparisons), `Duplicate ${kind} probe: ${name}`);
        catalog.comparisons[name] = comparison;
        catalog.profiles[name] = profile;

        const semantics = rule?.semantics ?? 'executable_model';
        if (kind === 'counterexample' || (rule && semantics === 'executable_model')) {
            assert.equal(typeof evaluate, 'function', `Missing model for ${kind} probe: ${name}`);
        }
        if (evaluate) catalog.models.set(name, evaluate);
        if (catalog.assertions) catalog.assertions.set(name, assertion);
        if (!rule) continue;

        const { name: ruleName = name, stage, sqlite, uql, prerequisites = [] } = rule;
        assert.ok(!catalog.rules.some(rule => rule.name === ruleName), `Duplicate ${kind} rule: ${ruleName}`);
        catalog.rules.push({ name: ruleName, stage, profile, semantics, sqlite, uql, prerequisites, composition: name });
    }
}

export function compileRegistry(suites) {
    const suiteIds = new Set();
    const capabilityCatalog = { comparisons: {}, profiles: {}, rules: [], models: new Map() };
    const counterexampleCatalog = {
        comparisons: {}, profiles: {}, rules: [], defects: [], models: new Map(), assertions: new Map()
    };
    const defectIds = new Set();
    const rejectionParityChecks = [];
    const rejectionIds = new Set();
    const allWitnesses = [...baseWitnesses()];

    for (const suite of suites) {
        assert.ok(suite.id && !suiteIds.has(suite.id), `Duplicate or missing suite id: ${suite.id}`);
        suiteIds.add(suite.id);
        allWitnesses.push(...(suite.witnesses ?? []));
        registerProbes(capabilityCatalog, 'capability', suite.capabilities ?? {});

        for (const { probes, ...defect } of suite.counterexamples ?? []) {
            assert.ok(!defectIds.has(defect.id), `Duplicate defect id: ${defect.id}`);
            defectIds.add(defect.id);
            counterexampleCatalog.defects.push({ ...defect, probes: Object.keys(probes) });
            registerProbes(counterexampleCatalog, 'counterexample', probes);
        }

        for (const check of suite.rejectionParity ?? []) {
            assert.ok(!rejectionIds.has(check.id), `Duplicate rejection parity check: ${check.id}`);
            rejectionIds.add(check.id);
            rejectionParityChecks.push(check);
        }
    }

    return { capabilityCatalog, counterexampleCatalog, rejectionParityChecks, allWitnesses };
}

const compiled = compileRegistry(suites);

export const capabilityCatalog = compiled.capabilityCatalog;
export const counterexampleCatalog = compiled.counterexampleCatalog;
export const rejectionParityChecks = compiled.rejectionParityChecks;
export const allWitnesses = compiled.allWitnesses;

export function buildAuditMatrix() {
    const domains = suites.map(suite => {
        const capProbes = Object.values(suite.capabilities ?? {});
        const capRules = capProbes.flatMap(probe => probe.rule ? [probe.rule] : []);
        const defects = suite.counterexamples ?? [];
        const rejections = suite.rejectionParity ?? [];
        return {
            id: suite.id,
            surface: suite.surface,
            capabilityProbes: capProbes.length,
            capabilityRules: capRules.length,
            executableSemanticRules: capRules.filter(rule => (rule.semantics ?? 'executable_model') === 'executable_model').length,
            counterexampleDefects: defects.length,
            rejectionParityChecks: rejections.length,
            totalDefects: defects.length + rejections.length,
            defectIds: [...defects.map(d => d.id), ...rejections.map(r => r.id)]
        };
    });
    const sum = key => domains.reduce((total, d) => total + d[key], 0);
    return {
        totals: {
            domains: domains.length,
            capabilityProbes: sum('capabilityProbes'),
            capabilityRules: sum('capabilityRules'),
            executableSemanticRules: sum('executableSemanticRules'),
            counterexampleDefects: sum('counterexampleDefects'),
            rejectionParityChecks: sum('rejectionParityChecks'),
            totalDefects: sum('totalDefects')
        },
        domains
    };
}
