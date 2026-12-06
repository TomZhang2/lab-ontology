function filteredNonNullValues(rows) {
    return rows.filter(([, flag, value]) => flag === 1 && value !== null).map(([, , value]) => value);
}

export default {
    id: 'aggregates',
    surface: 'FILTER-to-CASE lowering with NULL and DISTINCT aggregation',
    capabilities: {
        count_nonnull: {},
        case_true_only: {},
        filtered_count: {
            evaluate(rows) {
                const matched = filteredNonNullValues(rows).length;
                return { columns: ['matched', 'total'], rows: [[matched, rows.length]] };
            },
            rule: {
                stage: 'dialect_rewrite',
                sqlite: 'COUNT(v) FILTER (WHERE p)',
                uql: 'COUNT(CASE WHEN p THEN v ELSE NULL END)',
                prerequisites: ['count_nonnull', 'case_true_only']
            }
        },
        count_distinct_nonnull: {},
        filtered_distinct_count: {
            evaluate(rows) {
                const distinct = new Set(filteredNonNullValues(rows));
                return { columns: ['matched_distinct', 'total'], rows: [[distinct.size, rows.length]] };
            },
            rule: {
                stage: 'dialect_rewrite',
                sqlite: 'COUNT(DISTINCT v) FILTER (WHERE p)',
                uql: 'COUNT(DISTINCT CASE WHEN p THEN v ELSE NULL END)',
                prerequisites: ['count_nonnull', 'case_true_only', 'count_distinct_nonnull']
            }
        }
    }
};
