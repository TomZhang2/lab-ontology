export default {
    id: 'temporal',
    surface: 'EpochMillis calendar guards, negative modulo buckets and UtcDaysAgo NULL propagation',
    capabilities: {
        epoch_day_negative: {
            profile: 'onequery_native',
            evaluate: rows => ({ columns: ['bucket'], rows: rows.length ? [[-86400000]] : [] })
        },
        epoch_day_out_of_range: {
            profile: 'onequery_native',
            evaluate: rows => ({ columns: ['bucket'], rows: rows.length ? [[null]] : [] })
        },
        utc_days_ago_shifted: {
            profile: 'onequery_native',
            evaluate: rows => ({ columns: ['ago'], rows: rows.length ? [['2026-03-03T07:25:00Z']] : [] }),
            rule: {
                name: 'temporal_restatement_bindings',
                stage: 'engine_primitive',
                sqlite: 'Reuse numbered handles in strftime/modulo',
                uql: 'Restated epoch guard/arithmetic and timestampadd with occurrence bindings',
                prerequisites: ['epoch_day_negative', 'epoch_day_out_of_range']
            }
        }
    },
    counterexamples: [
        {
            id: 'utc_days_ago_null_days_divergence',
            title: 'UtcDaysAgo(ts, NULL) 在 SQLite 参考端退化为原时间戳，契约与 UQL 为 NULL',
            location: 'ontology/src/sqlite.telora (render_scalar_sql::UtcDaysAgo)',
            kind: 'reference_oracle_divergence',
            probes: {
                utc_days_ago_null_days: {
                    profile: 'onequery_native',
                    evaluate: rows => ({ columns: ['ago'], rows: rows.length ? [[null]] : [] }),
                    assertion: {
                        uqlStatus: 'passed',
                        sqliteDivergesFromContract: true,
                        sqliteExpectedRows: [['2026-03-05T07:25:00Z']]
                    },
                    rule: {
                        stage: 'engine_primitive',
                        sqlite: 'printf(%d, NULL) collapses to 0 days',
                        uql: 'concat propagates NULL (contract-aligned)'
                    }
                }
            }
        }
    ]
};
