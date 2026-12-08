import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { partitionRestatementViolations } from '../lib/uql-partition-restatement.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CURRENT = readFileSync(`${ROOT}ontology/src/uql.telora`, 'utf8');

// Before 844f1a7, emit_partitioned copied found.sql into the window and GROUP BY.
// The copied "?" did not append another occurrence, so the binding array was short.
const HISTORICAL_REUSE = `
def emit_partitioned: Fn(qb::Plan, qb::PartitionedTopN, RenderCtx) -> Emitted = fn(plan, pt, ctx) {
    let window_partition = array::map(
        pt.partition_by,
        fn(expr) {
            match find_expression(expr, ordered.expressions) {
                Some(found) => found.sql,
                None => fail!("partition key was not rendered", expr),
            }
        }
    );
    let window_order = array::fold(
        pt.order_by,
        window_initial,
        fn(state, item) {
            let rendered = match item.key {
                qb::OrderKey::Expr(expr) => match find_expression(expr, ordered.expressions) {
                    Some(found) => {sql: found.sql, ctx: state.ctx},
                    None => fail!("partition ordering key was not rendered", expr),
                },
                _ => order_key(item.key, plan, state.ctx),
            };
            {sql: array::push(state.sql, ordered_sql(rendered.sql, item.direction)), ctx: rendered.ctx}
        }
    );
    let grouping_sql = array::map(
        plan.grouping,
        fn(expr) {
            match find_expression(expr, ordered.expressions) {
                Some(found) => found.sql,
                None => fail!("partition grouping key was not rendered", expr),
            }
        }
    );
};
def emit_rows: Fn(qb::Plan, Bool, RenderCtx) -> Emitted = fn(raw, distinct, ctx) {
    raw
};
`;

test('reusing found.sql in emit_partitioned is rejected', () => {
  const violations = partitionRestatementViolations(HISTORICAL_REUSE);
  assert.ok(violations.length > 0);
  assert.match(
    violations.join('\n'),
    /reusing found\.sql drops the positional binding/,
  );
});

test('replacing render_exprs(pt.partition_by) with found.sql reuse is rejected', () => {
  const regressed = CURRENT.replace(
    'let window_partition = render_exprs(pt.partition_by, ordered.ctx);',
    `let window_partition = array::map(pt.partition_by, fn(expr) {
        match find_expression(expr, ordered.expressions) {
            Some(found) => found.sql,
            None => fail!("partition key was not rendered", expr),
        }
    });`,
  );
  assert.notEqual(regressed, CURRENT);
  const violations = partitionRestatementViolations(regressed);
  assert.match(violations.join('\n'), /reusing found\.sql drops the positional binding/);
});

test('current emit_partitioned restates partition, order, and group expressions', () => {
  assert.deepEqual(partitionRestatementViolations(CURRENT), []);
});
