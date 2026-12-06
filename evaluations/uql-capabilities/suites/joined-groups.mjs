function groupMetrics(rows) {
    const groups = new Map();
    for (const [id, flag, value] of rows) {
        let entry = groups.get(flag);
        if (!entry) {
            entry = [0, 0];
            groups.set(flag, entry);
        }
        if (id !== null) entry[0] += 1;
        if (value !== null) entry[1] += 1;
    }
    return groups;
}

export default {
    id: 'joined_groups',
    surface: 'JoinedGroups NULL-safe (<=>) alignment and ranked ratio comparisons',
    witnesses: [
        {
            name: 'null group alignment',
            rows: [[1, null, 7], [2, null, null], [3, 1, 5]]
        }
    ],
    capabilities: {
        joined_groups_null_key: {
            comparison: 'bag',
            profile: 'onequery_native',
            evaluate(rows) {
                return { columns: ['left_total', 'right_nonnull'], rows: [...groupMetrics(rows).values()] };
            },
            rule: {
                name: 'null_safe_group_alignment',
                stage: 'engine_primitive',
                sqlite: 'IS NULL pair equality alignment',
                uql: 'NULL-safe <=> group key alignment'
            }
        },
        joined_groups_ranked_ratio: {
            profile: 'onequery_native',
            evaluate(rows) {
                const ranked = [...groupMetrics(rows).entries()]
                    .filter(([, [, right]]) => right !== 0)
                    .map(([flag, [left, right]]) => ({ flag, left, right, ratio: left / right }))
                    .sort((a, b) => {
                        if (b.ratio !== a.ratio) return b.ratio - a.ratio;
                        if (a.flag === b.flag) return 0;
                        if (a.flag === null) return -1;
                        if (b.flag === null) return 1;
                        return a.flag - b.flag;
                    })
                    .slice(0, 2);
                return {
                    columns: ['left_total', 'right_nonnull', 'comparison_value'],
                    rows: ranked.map(item => [item.left, item.right, item.ratio])
                };
            },
            rule: {
                stage: 'engine_primitive',
                sqlite: 'CAST(AS REAL) / NULLIF ratio with null-safe ties',
                uql: 'CAST(AS DOUBLE) / NULLIF ratio with <=> alignment and NULLS FIRST ties',
                prerequisites: ['joined_groups_null_key']
            }
        }
    }
};
