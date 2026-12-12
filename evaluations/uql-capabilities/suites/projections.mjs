import { compareNullable } from './ordering.mjs';

export default {
    id: 'projections',
    surface: 'build_query_projected non-null wrapper and typed_projection renaming',
    capabilities: {
        checked_parse_unsigned_text: {
            profile: 'onequery_native',
            comparison: 'bag',
            evaluate(rows) {
                return { columns: ['padded', 'over_limit', 'malformed'], rows: rows.map(() => [42, null, null]) };
            },
            rule: {
                stage: 'ast_lowering',
                sqlite: 'ASCII digits and binary range comparison',
                uql: 'guarded BIGINT cast and occurrence-order bindings'
            }
        },
        nonnull_wrapper_with_selection: {
            evaluate(rows) {
                const filtered = rows
                    .filter(([, , value]) => value !== null)
                    .sort((a, b) => {
                        const cmpV = compareNullable(a[2], b[2], true);
                        return cmpV !== 0 ? cmpV : compareNullable(a[0], b[0], false);
                    })
                    .slice(0, 3);
                return {
                    columns: ['event_id', 'metric_val'],
                    rows: filtered.map(([id, , value]) => [id, value])
                };
            },
            rule: {
                stage: 'ast_lowering',
                sqlite: '__dari_nonnull + __q_result typed renaming',
                uql: '`__dari_nonnull` + `__q_result` typed renaming'
            }
        }
    },
    counterexamples: [
        {
            id: 'typed_projection_without_selection_dropped',
            title: 'selection 为 None 时，UQL 与 SQLite 均静默丢弃 typed_projection 列重命名',
            location: 'ontology/src/uql.telora (finish_query) / ontology/src/query.telora (select_result)',
            kind: 'shared_oracle_semantic_bug',
            probes: {
                typed_projection_without_selection: {
                    evaluate(rows) {
                        const sorted = [...rows].sort((a, b) => compareNullable(a[0], b[0], false));
                        return { columns: ['event_id'], rows: sorted.map(([id]) => [id]) };
                    },
                    assertion: {
                        uqlStatus: 'mismatch',
                        uqlActualColumns: ['id'],
                        sqliteDivergesFromContract: true,
                        sqliteExpectedColumns: ['id']
                    },
                    rule: {
                        stage: 'ast_lowering',
                        sqlite: 'select_result returns unrenamed base query when selection is None',
                        uql: 'finish_query drops typed_projection when selection is None'
                    }
                }
            }
        }
    ]
};
