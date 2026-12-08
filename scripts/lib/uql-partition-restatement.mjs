const FIX =
  'emit_partitioned must restate PARTITION BY, ORDER BY, and GROUP BY through render_exprs or order_key; reusing found.sql drops the positional binding';

export function emitPartitionedBody(source) {
  const start = source.search(/^def emit_partitioned:/m);
  if (start < 0) return null;
  const rest = source.slice(start);
  const next = rest.slice(1).search(/\ndef /);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

export function partitionRestatementViolations(source) {
  const body = emitPartitionedBody(source);
  if (body == null) {
    return [`missing emit_partitioned: ${FIX}`];
  }
  const violations = [];
  if (!body.includes('render_exprs(pt.partition_by')) {
    violations.push(`PARTITION BY does not call render_exprs(pt.partition_by): ${FIX}`);
  }
  if (!body.includes('order_key(item.key, plan, state.ctx)')) {
    violations.push(`window ORDER BY does not call order_key: ${FIX}`);
  }
  if (!body.includes('render_exprs(plan.grouping')) {
    violations.push(`GROUP BY does not call render_exprs(plan.grouping): ${FIX}`);
  }
  if (body.includes('find_expression') || body.includes('found.sql')) {
    violations.push(FIX);
  }
  return violations;
}
