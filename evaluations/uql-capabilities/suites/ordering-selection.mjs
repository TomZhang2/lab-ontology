import { compareNullable } from './ordering.mjs';

function sortNullOrder(rows, descending) {
    const sorted = [...rows].sort(([idA, flagA], [idB, flagB]) => {
        return compareNullable(flagA, flagB, descending) || idA - idB;
    });
    return { columns: ['id', 'flag'], rows: sorted.map(([id, flag]) => [id, flag]) };
}

function countDistinctIds(rows) {
    return { columns: ['count'], rows: [[new Set(rows.map(([id]) => id)).size]] };
}

const missingCountColumn = { uqlStatus: 'error', errorPattern: /no such column/ };

const countAliasRule = {
    stage: 'ast_lowering',
    sqlite: 'SELECT count(1) AS count',
    uql: 'SELECT count(1) (missing AS `count`)'
};

export default {
    id: 'ordering_selection',
    surface: 'NULLS FIRST/LAST ordering, count-plan wrappers and ResultSelection validation',
    capabilities: {
        null_order_asc: {
            evaluate: rows => sortNullOrder(rows, false)
        },
        null_order_desc: {
            evaluate: rows => sortNullOrder(rows, true),
            rule: {
                name: 'null_ordering',
                stage: 'dialect_rewrite',
                sqlite: 'Default ASC NULLS FIRST / DESC NULLS LAST',
                uql: 'Explicit ASC NULLS FIRST / DESC NULLS LAST',
                prerequisites: ['null_order_asc']
            }
        }
    },
    counterexamples: [
        {
            id: 'count_plan_missing_alias',
            title: 'GroupCount / SetCount / JoinedGroupCount 缺失 AS `count` 别名',
            location: 'ontology/src/uql.telora (count_over, emit_joined_groups)',
            kind: 'execution_error_and_column_mismatch',
            probes: {
                // intent::result_columns publishes the count_column metadata for GroupCount.
                group_count_direct: {
                    evaluate: countDistinctIds,
                    assertion: {
                        uqlStatus: 'mismatch',
                        uqlActualRows: [[6]]
                    }
                },
                selected_group_count: {
                    evaluate: countDistinctIds,
                    assertion: missingCountColumn,
                    rule: {
                        name: 'group_count_alias',
                        ...countAliasRule,
                        prerequisites: ['group_count_direct']
                    }
                },
                selected_set_count: {
                    evaluate: countDistinctIds,
                    assertion: missingCountColumn,
                    rule: {
                        name: 'set_count_alias',
                        ...countAliasRule
                    }
                },
                selected_joined_group_count: {
                    profile: 'onequery_native',
                    evaluate: rows => ({ columns: ['count'], rows: [[new Set(rows.map(([, flag]) => flag)).size]] }),
                    assertion: missingCountColumn,
                    rule: {
                        name: 'joined_group_count_alias',
                        ...countAliasRule
                    }
                }
            }
        }
    ],
    rejectionParity: [
        {
            id: 'empty_order_selection',
            location: 'ontology/src/uql.telora (render_selection)',
            sqlite: {
                target: '@test/capability_probes:empty_order_selection_sqlite',
                rejected: /final take requires nonempty order_by/
            },
            uql: {
                target: '@test/capability_probes:empty_order_selection_uql',
                sqlMatches: /LIMIT 1$/,
                sqlOmits: /ORDER BY/
            }
        }
    ]
};
