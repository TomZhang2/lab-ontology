import { compareNullable } from './ordering.mjs';

function byValueThenId(a, b) {
    return compareNullable(a[2], b[2], true) || a[0] - b[0];
}

function byDescendingId(a, b) {
    return b[0] - a[0];
}

function rankedGroups(rows, compare) {
    const groups = Map.groupBy(rows, ([, flag]) => flag);
    return [...groups].sort(([a], [b]) => compareNullable(a, b))
        .map(([flag, group]) => [flag, group.sort(compare)]);
}

export default {
    id: 'partition_latest',
    surface: 'PartitionedTopN window aliases, hidden keys and staged Latest reductions',
    witnesses: [
        {
            name: 'latest null tie and all-null group',
            rows: [[1, 1, null], [2, 1, 7], [3, 0, null]]
        }
    ],
    capabilities: {
        partition_unaliased_expr_alias: {
            evaluate(rows) {
                const winners = rankedGroups(rows, byDescendingId);
                return { columns: ['flag', null], rows: winners.map(([flag, group]) => [flag, group[0][0]]) };
            },
            rule: {
                stage: 'ast_lowering',
                sqlite: 'Named partition key followed by an anonymous expression',
                uql: 'Preserve explicit column names, projection order and values'
            }
        },
        partition_top_n_hidden_key: {
            evaluate(rows) {
                const winners = rankedGroups(rows, byValueThenId);
                return { columns: ['id'], rows: winners.map(([, group]) => [group[0][0]]) };
            },
            rule: {
                stage: 'dialect_rewrite',
                sqlite: 'row_number() OVER with __q_pk_<i>',
                uql: 'row_number() OVER with `__q_pk_<i>` and NULLS FIRST/LAST'
            }
        },
        latest_with_filtered_aggregate: {
            evaluate(rows) {
                const out = rankedGroups(rows, byValueThenId).map(([flag, groupRows]) => {
                    const top = groupRows[0];
                    const latestId = top[2] !== null ? top[0] : null;
                    const matchedV = groupRows.filter(([, f, v]) => f === 1 && v !== null).length;
                    return [flag, latestId, matchedV];
                });
                return { columns: ['flag', 'latest_id', 'matched_v'], rows: out };
            },
            rule: {
                stage: 'dialect_rewrite',
                sqlite: '__latest_stage + FILTER (WHERE p)',
                uql: '__latest_stage + CASE WHEN p THEN v ELSE NULL END'
            }
        }
    },
    counterexamples: [
        {
            id: 'partition_internal_alias_collision',
            title: 'PartitionedTopN 允许用户投影列命名为 __q_rn，与窗口行号列冲突导致双端返回错误行',
            location: 'ontology/src/query.telora (partition_structure_ok) / sqlite.telora / uql.telora',
            kind: 'shared_oracle_semantic_bug',
            probes: {
                partition_internal_alias_collision: {
                    evaluate(rows) {
                        const winners = rankedGroups(rows, byDescendingId);
                        return { columns: ['__q_rn'], rows: winners.map(([, group]) => [group[0][0]]) };
                    },
                    assertion: {
                        uqlStatus: 'mismatch',
                        uqlActualRows: [[1]],
                        sqliteDivergesFromContract: true,
                        sqliteExpectedRows: [[1]]
                    },
                    rule: {
                        stage: 'ast_lowering',
                        sqlite: 'Duplicate __q_rn in __partitioned',
                        uql: 'Duplicate `__q_rn` in `__q_partitioned`'
                    }
                }
            }
        }
    ]
};
