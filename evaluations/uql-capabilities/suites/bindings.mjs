export default {
    id: 'bindings',
    surface: 'Numbered handle allocation vs occurrence-order positional ? expansion',
    capabilities: {
        binding_occurrences: {
            comparison: 'bag',
            evaluate(rows) {
                return { columns: ['first', 'second', 'again'], rows: rows.map(() => [7, 1, 7]) };
            },
            rule: {
                name: 'positional_bindings',
                stage: 'ast_lowering',
                sqlite: 'Numbered handles',
                uql: 'Positional occurrences'
            }
        }
    },
    counterexamples: [{
        id: 'nested_comparison_grouping',
        title: '嵌套等值比较丢失操作数括号',
        location: 'ontology/src/uql.telora and ontology/src/sqlite.telora',
        kind: 'shared_oracle_semantic_bug',
        probes: {
            nested_equality: {
                comparison: 'bag',
                evaluate: rows => ({ columns: ['id'], rows: rows.map(([id]) => [id]) }),
                assertion: { uqlStatus: 'mismatch', uqlActualRows: [], sqliteDivergesFromContract: true, sqliteExpectedRows: [] },
                rule: {
                    stage: 'ast_lowering',
                    sqlite: 'Nested equality with numbered binds',
                    uql: 'Nested equality with positional binds'
                }
            }
        }
    }]
};
