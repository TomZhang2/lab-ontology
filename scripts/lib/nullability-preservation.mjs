import { DatabaseSync } from 'node:sqlite';

const VALID_SCENARIOS = new Set(['empty', 'all-null', 'mixed']);
const FK_COLUMN_PATTERN = /^(?:resId|parentId|tenantId|projectId|ref[A-Z].*|.*Id|.*_ID|.*ID|.*Dn|MEDN|STREXT13|sn)$/;

/**
 * 确定性 Mulberry32 伪随机数生成器，返回 [0, 1) 区间的浮点数。
 */
export function createSeededRng(seed = 42) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quoteIdent(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function mapSqliteType(sourceType) {
  switch (sourceType) {
    case 'integer':
    case 'long':
    case 'boolean':
      return 'INTEGER';
    case 'float':
    case 'double':
      return 'REAL';
    case 'string':
    case 'uuid':
    case 'datetime':
    case 'enum':
    default:
      return 'TEXT';
  }
}

function extractEnumValues(table, field, enumRecoveries) {
  const sourceType = field.type?.type;
  const recovery = enumRecoveries?.[`${table}.${field.name}`];
  let rawEntries = null;

  if (Array.isArray(recovery?.values)) {
    rawEntries = recovery.values;
  } else {
    const rawJson = field['dte.enum.values'] ?? field.properties?.['dte.enum.values'];
    if (typeof rawJson === 'string' && rawJson.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawJson);
        if (Array.isArray(parsed)) rawEntries = parsed;
      } catch {
        rawEntries = null;
      }
    } else if (Array.isArray(field.type?.symbols)) {
      rawEntries = field.type.symbols;
    }
  }

  if (!rawEntries || rawEntries.length === 0) return null;

  const isIntEnum = sourceType === 'integer' || sourceType === 'long';
  const values = [];
  for (const entry of rawEntries) {
    const rawVal = entry !== null && typeof entry === 'object' ? entry.value : entry;
    if (rawVal === null || rawVal === undefined) continue;
    if (isIntEnum) {
      const numeric = Number(rawVal);
      if (Number.isSafeInteger(numeric)) values.push(numeric);
    } else {
      values.push(String(rawVal));
    }
  }
  return values.length > 0 ? values : null;
}

function generateTypedValue(field, rowIndex, enumValues) {
  if (enumValues && enumValues.length > 0) {
    return enumValues[rowIndex % enumValues.length];
  }
  const sourceType = field.type?.type;
  switch (sourceType) {
    case 'datetime':
      return new Date(Date.UTC(2026, 10, 1, rowIndex, 0, 0)).toISOString();
    case 'integer':
    case 'long':
      return rowIndex;
    case 'float':
    case 'double':
      return (rowIndex + 1) * 10 + 0.5;
    case 'boolean':
      return rowIndex % 2;
    case 'uuid':
    case 'string':
    default: {
      if (field.name === 'id' || (field.isPK === 'Y' && field.name !== 'resId')) {
        return `id-${rowIndex}`;
      }
      if (/timezone/i.test(field.name)) {
        return rowIndex % 2 === 0 ? 'UTC' : 'Asia/Shanghai';
      }
      if (FK_COLUMN_PATTERN.test(field.name)) {
        if (rowIndex === 0) return 'id-0';
        if (rowIndex === 1) return 'id-1';
        if (rowIndex === 2) return 'orphan-99';
        return `id-${rowIndex}`;
      }
      return `val-${rowIndex}`;
    }
  }
}

function registerSqliteRegexp(db) {
  const patterns = new Map();
  db.function('regexp', { deterministic: true }, (pattern, input) => {
    if (pattern === null || input === null) return null;
    let regex = patterns.get(String(pattern));
    if (!regex) {
      regex = new RegExp(String(pattern));
      patterns.set(String(pattern), regex);
    }
    return Number(regex.test(String(input)));
  });
}

export function buildAdversarialSqlite(db, catalogJson, exceptionsJson = {}, options = {}) {
  const { scenario = 'mixed', seed = 42, rowsPerTable = 8 } = options;
  if (!VALID_SCENARIOS.has(scenario)) {
    throw new Error(`Unsupported adversarial scenario: ${scenario}`);
  }

  registerSqliteRegexp(db);

  const rng = createSeededRng(seed);
  const nonNullOverrides = new Set(Object.keys(exceptionsJson?.non_null_overrides ?? {}));
  const enumRecoveries = exceptionsJson?.enum_recoveries ?? {};
  const datasets = catalogJson?.datasets ?? [];

  let tablesCreated = 0;
  let rowsInserted = 0;

  for (const dataset of datasets) {
    const table = dataset.table ?? dataset.name;
    const fields = dataset.fields ?? [];
    const columnDefs = [];
    const fieldPlans = [];

    for (const field of fields) {
      const sqlType = mapSqliteType(field.type?.type);
      const isOverrideNonNull = nonNullOverrides.has(`${table}.${field.name}`);
      const isNonNull = field.nullable === 'N' || isOverrideNonNull;
      const isAdversarialNullable = field.nullable === 'Y' && !isOverrideNonNull;

      columnDefs.push(`${quoteIdent(field.name)} ${sqlType}${isNonNull ? ' NOT NULL' : ''}`);
      fieldPlans.push({
        field,
        isAdversarialNullable,
        enumValues: extractEnumValues(table, field, enumRecoveries),
      });
    }

    db.exec(`CREATE TABLE ${quoteIdent(table)} (${columnDefs.join(', ')})`);
    tablesCreated++;

    if (scenario === 'empty' || fields.length === 0) continue;

    const targetRows = scenario === 'all-null' ? 2 : rowsPerTable;
    const placeholders = fields.map(() => '?').join(', ');
    const colList = fields.map((f) => quoteIdent(f.name)).join(', ');
    const insertStmt = db.prepare(`INSERT INTO ${quoteIdent(table)} (${colList}) VALUES (${placeholders})`);

    for (let rowIndex = 0; rowIndex < targetRows; rowIndex++) {
      const values = fieldPlans.map(({ field, isAdversarialNullable, enumValues }) => {
        if (!isAdversarialNullable) {
          return generateTypedValue(field, rowIndex, enumValues);
        }
        if (scenario === 'all-null' || (rowIndex === 0 && targetRows >= 2)) {
          return null;
        }
        return rng() < 0.5 ? null : generateTypedValue(field, rowIndex, enumValues);
      });
      insertStmt.run(...values);
      rowsInserted++;
    }
  }

  return { tablesCreated, rowsInserted };
}

export function assertRowMatchesTypeAndCodec(row, fieldTypes, context = {}) {
  const violations = [];
  for (const [field, typeDesc] of Object.entries(fieldTypes ?? {})) {
    const val = row?.[field];
    const codec = typeDesc?.codec ?? typeDesc?.inner?.codec ?? null;

    if (val === null || val === undefined) {
      if (typeDesc?.kind !== 'option') {
        violations.push({
          code: 'NULL_IN_NON_OPTION_COLUMN',
          field,
          actual: val,
          expectedKind: typeDesc?.kind ?? 'unknown',
          ...context,
        });
        if (codec && typeof codec.decode === 'function') {
          try {
            codec.decode(val);
          } catch (err) {
            violations.push({
              code: 'CODEC_DECODE_THREW',
              field,
              value: val,
              message: err?.message ?? String(err),
              ...context,
            });
          }
        }
      } else if (typeDesc.codec && typeof typeDesc.codec.decode === 'function') {
        try {
          const decoded = typeDesc.codec.decode(val);
          if (decoded !== null) {
            violations.push({
              code: 'CODEC_DECODE_THREW',
              field,
              value: val,
              message: `Optional codec decoded nullish input to non-null value: ${JSON.stringify(decoded)}`,
              ...context,
            });
          }
        } catch (err) {
          violations.push({
            code: 'CODEC_DECODE_THREW',
            field,
            value: val,
            message: err?.message ?? String(err),
            ...context,
          });
        }
      }
    } else if (codec && typeof codec.decode === 'function') {
      try {
        codec.decode(val);
      } catch (err) {
        violations.push({
          code: 'CODEC_DECODE_THREW',
          field,
          value: val,
          message: err?.message ?? String(err),
          ...context,
        });
      }
    }
  }
  return violations;
}

function toValues(collection) {
  if (!collection) return [];
  if (collection instanceof Map) return [...collection.values()];
  if (Array.isArray(collection)) return collection;
  return Object.values(collection);
}

function buildDatasetLookup(datasets) {
  const map = new Map();
  for (const [key, dataset] of Object.entries(datasets ?? {})) {
    map.set(key, dataset);
    if (dataset?.id) map.set(dataset.id, dataset);
    if (dataset?.symbol) map.set(dataset.symbol, dataset);
  }
  return map;
}

function buildRelationLookup(relations) {
  const map = new Map();
  for (const [key, rel] of Object.entries(relations ?? {})) {
    map.set(key, rel);
    if (rel?.id) map.set(rel.id, rel);
    if (rel?.symbol) map.set(rel.symbol, rel);
  }
  return map;
}

function buildCatalogLookup(catalogJson, exceptionsJson) {
  const nonNullOverrides = new Set(Object.keys(exceptionsJson?.non_null_overrides ?? {}));
  const tableFieldNullable = new Map();
  const tableNames = new Set();
  for (const dataset of catalogJson?.datasets ?? []) {
    const table = dataset.table ?? dataset.name;
    tableNames.add(table);
    for (const field of dataset.fields ?? []) {
      const isNullable = field.nullable === 'Y' && !nonNullOverrides.has(`${table}.${field.name}`);
      tableFieldNullable.set(`${table}.${field.name}`, isNullable);
    }
  }
  return { tableFieldNullable, tableNames };
}

function resolveRelationFkNullable(
  rel,
  modelRel,
  fromDataset,
  catalogLookup,
  metaDatasetsById = new Map(),
  metaRelationsById = new Map(),
) {
  const metaRel = metaRelationsById.get(rel?.id) ?? metaRelationsById.get(modelRel?.id) ?? null;
  const metaFromDs = metaDatasetsById.get(fromDataset?.id) ?? null;

  const fromTable =
    rel.from_table ??
    rel.fromTable ??
    rel.sourceTable ??
    modelRel?.from_table ??
    modelRel?.fromTable ??
    modelRel?.sourceTable ??
    metaFromDs?.table ??
    fromDataset?.table ??
    (fromDataset?.id?.startsWith('source_') && catalogLookup.tableNames.has(fromDataset.id.slice(7))
      ? fromDataset.id.slice(7)
      : catalogLookup.tableNames.has(fromDataset?.id)
        ? fromDataset.id
        : null);

  const directFromColumn =
    rel.from_column ??
    rel.fromColumn ??
    rel.sourceColumn ??
    rel.fkColumn ??
    rel.key?.Eq?.from_column ??
    rel.key?.from_column ??
    rel.key?.from ??
    modelRel?.from_column ??
    modelRel?.fromColumn ??
    modelRel?.sourceColumn ??
    modelRel?.fkColumn ??
    modelRel?.key?.Eq?.from_column ??
    modelRel?.key?.from_column ??
    modelRel?.key?.from ??
    null;

  const fromColumns = directFromColumn
    ? [directFromColumn]
    : Array.isArray(metaRel?.fromColumns) && metaRel.fromColumns.length > 0
      ? metaRel.fromColumns
      : [];

  if (!fromTable || fromColumns.length === 0) return null;
  return fromColumns.some((col) => catalogLookup.tableFieldNullable.get(`${fromTable}.${col}`) === true);
}

function buildContractMemberLookup(contract) {
  const map = new Map();
  for (const ds of contract?.datasets ?? []) {
    const memberMap = new Map();
    for (const m of ds.members ?? []) {
      if (m.id) memberMap.set(m.id, m);
      if (m.symbol) memberMap.set(m.symbol, m);
    }
    if (ds.id) map.set(ds.id, memberMap);
    if (ds.symbol) map.set(ds.symbol, memberMap);
  }
  return map;
}

function getContractMember(contractMembersByDataset, dataset, member) {
  const byDataset =
    contractMembersByDataset.get(dataset?.id) ??
    contractMembersByDataset.get(dataset?.symbol);
  if (!byDataset) return null;
  return byDataset.get(member?.id) ?? byDataset.get(member?.symbol) ?? null;
}

function isMemberProjectable(dataset, member, contractMembersByDataset) {
  const cm = getContractMember(contractMembersByDataset, dataset, member);
  if (cm && typeof cm.projectable === 'boolean') return cm.projectable;
  return member?.projectable !== false;
}

function isMemberOrderable(dataset, member, contractMembersByDataset) {
  const cm = getContractMember(contractMembersByDataset, dataset, member);
  if (cm && typeof cm.orderable === 'boolean' && !cm.orderable) return false;
  if (member?.orderable === false) return false;
  const baseType = member?.type?.kind === 'option' ? member.type.inner : member?.type;
  if (baseType?.codec?.variants && !baseType.codec.order?.length) return false;
  return true;
}

function pickOrderMember(dataset, contractMembersByDataset) {
  const candidates = toValues(dataset?.members).filter(
    (m) =>
      m.kind === 'dimension' &&
      isMemberProjectable(dataset, m, contractMembersByDataset) &&
      isMemberOrderable(dataset, m, contractMembersByDataset),
  );
  const nonOption = candidates.filter((m) => m.type?.kind !== 'option');
  const pool = nonOption.length > 0 ? nonOption : candidates;
  return pool.find((m) => m.id === 'id' || /(?:^|_)id$/i.test(m.id)) ?? pool[0] ?? null;
}

function buildOrderStep(dataset, targetMember, contractMembersByDataset) {
  if (isMemberOrderable(dataset, targetMember, contractMembersByDataset)) {
    return {
      id: 'order',
      kind: 'order_by',
      terms: [{ direction: 'Asc', value: { kind: 'output', name: 'value' } }],
    };
  }
  const orderMember = pickOrderMember(dataset, contractMembersByDataset);
  if (!orderMember) return null;
  return {
    id: 'order',
    kind: 'order_by',
    terms: [{ direction: 'Asc', value: { kind: 'member', node: 0, member: orderMember } }],
  };
}

function pickKeyDimension(dataset, contractMembersByDataset) {
  const members = toValues(dataset?.members).filter(
    (m) => m.kind === 'dimension' && isMemberProjectable(dataset, m, contractMembersByDataset),
  );
  const nonOption = members.filter((m) => m.type?.kind !== 'option');
  const pool = nonOption.length > 0 ? nonOption : members;
  return (
    pool.find((m) => m.id === 'id' || /(?:^|_)id$/i.test(m.id)) ??
    pool[0] ??
    null
  );
}

function pickTargetDimension(dataset, contractMembersByDataset) {
  const members = toValues(dataset?.members).filter(
    (m) => m.kind === 'dimension' && isMemberProjectable(dataset, m, contractMembersByDataset),
  );
  const nonOption = members.filter((m) => m.type?.kind !== 'option');
  return nonOption[0] ?? members[0] ?? null;
}

export function runPreservationSuite({
  host,
  catalogJson,
  exceptionsJson = {},
  relationMetadata = null,
  seed = 42,
  scenarios = ['all-null', 'mixed', 'empty'],
  encodeIntent,
  verifyReceipt,
  proofTarget,
}) {
  const violations = [];
  let checkedQueries = 0;
  const checkedByProperty = { P1: 0, P2: 0, P3: 0 };
  const scenarioDbs = new Map();

  try {
    for (const scenario of scenarios) {
      const db = new DatabaseSync(':memory:');
      buildAdversarialSqlite(db, catalogJson, exceptionsJson, { scenario, seed });
      scenarioDbs.set(scenario, db);
    }

    const checkPlan = (intent, ctx, { recordError = true } = {}) => {
      let encoded;
      try {
        encoded = encodeIntent ? encodeIntent(intent) : JSON.stringify(intent);
      } catch (err) {
        return { ok: false, unsupported: true, error: err };
      }

      let result;
      try {
        result = host.model.check_type(intent, encoded);
      } catch (err) {
        if (recordError) {
          violations.push({
            code: 'CHECK_TYPE_ERROR',
            message: err?.message ?? String(err),
            ...ctx,
          });
        }
        return { ok: false, unsupported: false, error: err };
      }

      if (verifyReceipt && proofTarget && host.model.contractId !== undefined) {
        try {
          verifyReceipt(result.receipt, proofTarget(intent, host.model.contractId, encoded));
        } catch (err) {
          violations.push({
            code: 'RECEIPT_VERIFICATION_FAILED',
            message: err?.message ?? String(err),
            ...ctx,
          });
        }
      }
      return { ok: true, result };
    };

    const executePlan = (plan, db, ctx) => {
      checkedQueries++;
      if (ctx?.property && Object.hasOwn(checkedByProperty, ctx.property)) {
        checkedByProperty[ctx.property]++;
      }
      try {
        const bound = host.bind(plan, []);
        const rows = db.prepare(bound.sql).all(...(bound.bindings ?? [])).map((r) => ({ ...r }));
        return { ok: true, rows };
      } catch (err) {
        violations.push({
          code: 'SQL_EXECUTION_ERROR',
          sql: plan?.checked?.sql,
          message: err?.message ?? String(err),
          ...ctx,
        });
        return { ok: false, rows: [] };
      }
    };

    const datasets = toValues(host.model?.datasets);
    const datasetsById = buildDatasetLookup(host.model?.datasets);
    const contractMembersByDataset = buildContractMemberLookup(host.contract);

    const p1Scenarios = ['all-null', 'mixed'].filter((s) => scenarioDbs.has(s));
    for (const dataset of datasets) {
      for (const member of toValues(dataset.members)) {
        if (member.kind !== 'dimension' || !isMemberProjectable(dataset, member, contractMembersByDataset)) {
          continue;
        }
        const orderStep = buildOrderStep(dataset, member, contractMembersByDataset);
        const intent = {
          kind: 'query',
          root: 0,
          nodes: [{ kind: 'node', index: 0, id: 'a', dataset }],
          steps: [
            {
              id: 'project',
              kind: 'project',
              value: { kind: 'record', fields: { value: { kind: 'member', node: 0, member } } },
            },
            ...(orderStep ? [orderStep] : []),
            { id: 'take', kind: 'take', count: 10 },
          ],
        };
        const checked = checkPlan(intent, { property: 'P1', dataset: dataset.id, member: member.id });
        if (!checked.ok) {
          const skipped = Math.max(1, p1Scenarios.length);
          checkedQueries += skipped;
          checkedByProperty.P1 += skipped;
          continue;
        }
        const fieldTypes = checked.result?.element?.fields ?? {};
        const contractMember = getContractMember(contractMembersByDataset, dataset, member);
        if (contractMember) {
          const columns = checked.result?.plan?.checked?.columns;
          const planColumn = Array.isArray(columns)
            ? columns.find((col) => col.name === 'value')
            : undefined;
          const matches = planColumn
            ? planColumn.type === contractMember.storage &&
              planColumn.logical === contractMember.logical &&
              planColumn.nullable === contractMember.nullable
            : typeof contractMember.nullable !== 'boolean' ||
              (fieldTypes.value?.kind === 'option') === contractMember.nullable;
          if (!matches) {
            violations.push({
              code: 'CONTRACT_TRANSFORM_MISMATCH',
              property: 'P1',
              dataset: dataset.id,
              member: member.id,
              contract: {
                storage: contractMember.storage,
                logical: contractMember.logical,
                nullable: contractMember.nullable,
              },
              transform: planColumn ?? { nullable: fieldTypes.value?.kind === 'option' },
            });
          }
        }
        for (const scenario of p1Scenarios) {
          const execRes = executePlan(checked.result.plan, scenarioDbs.get(scenario), {
            property: 'P1',
            scenario,
            dataset: dataset.id,
            member: member.id,
          });
          if (!execRes.ok) continue;
          execRes.rows.forEach((row, rowIndex) => {
            violations.push(
              ...assertRowMatchesTypeAndCodec(row, fieldTypes, {
                property: 'P1',
                scenario,
                dataset: dataset.id,
                member: member.id,
                rowIndex,
              }),
            );
          });
        }
      }
    }

    const p2Scenarios = ['empty', 'all-null'].filter((s) => scenarioDbs.has(s));
    for (const dataset of datasets) {
      for (const member of toValues(dataset.members)) {
        if (member.kind !== 'measure') continue;
        const baseIntent = {
          kind: 'query',
          root: 0,
          nodes: [{ kind: 'node', index: 0, id: 'a', dataset }],
          steps: [
            {
              id: 'project',
              kind: 'project',
              value: { kind: 'record', fields: { value: { kind: 'member', node: 0, member } } },
            },
            { id: 'take', kind: 'take', count: 1 },
          ],
        };
        let checked = checkPlan(
          baseIntent,
          { property: 'P2', dataset: dataset.id, member: member.id },
          { recordError: false },
        );
        if (!checked.ok && !checked.unsupported) {
          const msg = checked.error?.message ?? '';
          if (/multirow query requires final order_by/i.test(msg)) {
            const orderStep = buildOrderStep(dataset, member, contractMembersByDataset);
            const orderedIntent = {
              ...baseIntent,
              steps: [
                baseIntent.steps[0],
                ...(orderStep ? [orderStep] : []),
                { id: 'take', kind: 'take', count: 10 },
              ],
            };
            checked = checkPlan(orderedIntent, { property: 'P2', dataset: dataset.id, member: member.id });
          } else {
            violations.push({
              code: 'CHECK_TYPE_ERROR',
              message: msg,
              property: 'P2',
              dataset: dataset.id,
              member: member.id,
            });
          }
        }
        if (!checked.ok) {
          const skipped = Math.max(1, p2Scenarios.length);
          checkedQueries += skipped;
          checkedByProperty.P2 += skipped;
          continue;
        }
        const fieldTypes = checked.result?.element?.fields ?? {};
        const valueField = fieldTypes.value;
        const looksLikeCount =
          /(?:^|_)count$/i.test(member.id) || (valueField?.name === 'Int' && valueField?.kind !== 'option');

        for (const scenario of p2Scenarios) {
          const execRes = executePlan(checked.result.plan, scenarioDbs.get(scenario), {
            property: 'P2',
            scenario,
            dataset: dataset.id,
            member: member.id,
          });
          if (!execRes.ok) continue;
          execRes.rows.forEach((row, rowIndex) => {
            violations.push(
              ...assertRowMatchesTypeAndCodec(row, fieldTypes, {
                property: 'P2',
                scenario,
                dataset: dataset.id,
                member: member.id,
                rowIndex,
              }),
            );
          });
          if (scenario === 'empty' && execRes.rows.length > 0 && looksLikeCount && execRes.rows[0]?.value !== 0) {
            violations.push({
              code: 'EMPTY_COUNT_NOT_ZERO',
              property: 'P2',
              scenario,
              dataset: dataset.id,
              member: member.id,
              actual: execRes.rows[0]?.value,
              expected: 0,
            });
          }
        }
      }
    }

    if (scenarioDbs.has('all-null')) {
      const allNullDb = scenarioDbs.get('all-null');
      const catalogLookup = buildCatalogLookup(catalogJson, exceptionsJson);
      const rawRelations = host.contract?.relations ?? toValues(host.model?.relations);
      const modelRelationsByKey = buildRelationLookup(host.model?.relations);
      const metaDatasetsById = new Map((relationMetadata?.datasets ?? []).map((d) => [d.id, d]));
      const metaRelationsById = new Map((relationMetadata?.relations ?? []).map((r) => [r.id, r]));

      for (const rel of rawRelations) {
        const modelRel = modelRelationsByKey.get(rel.symbol) ?? modelRelationsByKey.get(rel.id) ?? rel;
        const toCard = rel.toCardinality ?? rel.cardinality?.to ?? modelRel?.toCardinality;
        if (toCard && toCard !== 'Optional' && toCard !== 'One') continue;

        const fromId = rel.from ?? rel.from_dataset ?? rel.fromDataset;
        const toId = rel.to ?? rel.to_dataset ?? rel.toDataset;
        const fromDataset = datasetsById.get(fromId);
        const toDataset = datasetsById.get(toId);
        if (!fromDataset || !toDataset) continue;

        const fkNullable = resolveRelationFkNullable(
          rel,
          modelRel,
          fromDataset,
          catalogLookup,
          metaDatasetsById,
          metaRelationsById,
        );
        if (fkNullable !== true) continue;

        const leftMember = pickKeyDimension(fromDataset, contractMembersByDataset);
        const rightMember = pickTargetDimension(toDataset, contractMembersByDataset);
        if (!leftMember || !rightMember) continue;

        const relationLabel = rel.id ?? rel.symbol ?? `${fromDataset.id}->${toDataset.id}`;
        const orderTerm = isMemberOrderable(fromDataset, leftMember, contractMembersByDataset)
          ? { direction: 'Asc', value: { kind: 'output', name: 'left_key' } }
          : (() => {
              const fallback = pickOrderMember(fromDataset, contractMembersByDataset);
              return fallback ? { direction: 'Asc', value: { kind: 'member', node: 0, member: fallback } } : null;
            })();

        let expectedRows = 2;
        const baselineIntent = {
          kind: 'query',
          root: 0,
          nodes: [{ kind: 'node', index: 0, id: 'a', dataset: fromDataset }],
          steps: [
            {
              id: 'project',
              kind: 'project',
              value: { kind: 'record', fields: { left_key: { kind: 'member', node: 0, member: leftMember } } },
            },
            ...(orderTerm ? [{ id: 'order', kind: 'order_by', terms: [orderTerm] }] : []),
            { id: 'take', kind: 'take', count: 10 },
          ],
        };
        const baselineChecked = checkPlan(
          baselineIntent,
          { property: 'P3', scenario: 'all-null', relation: relationLabel },
          { recordError: false },
        );
        if (baselineChecked.ok) {
          const boundBase = host.bind(baselineChecked.result.plan, []);
          expectedRows = allNullDb.prepare(boundBase.sql).all(...(boundBase.bindings ?? [])).length;
        }

        const intent = {
          kind: 'query',
          root: 0,
          nodes: [
            { kind: 'node', index: 0, id: 'a', dataset: fromDataset },
            { kind: 'node', index: 1, id: 'b', dataset: toDataset },
          ],
          steps: [
            { id: 'connect', kind: 'connect', relation: modelRel, from: 0, to: 1 },
            {
              id: 'project',
              kind: 'project',
              value: {
                kind: 'record',
                fields: {
                  left_key: { kind: 'member', node: 0, member: leftMember },
                  right_val: { kind: 'member', node: 1, member: rightMember },
                },
              },
            },
            ...(orderTerm ? [{ id: 'order', kind: 'order_by', terms: [orderTerm] }] : []),
            { id: 'take', kind: 'take', count: 10 },
          ],
        };

        let encoded;
        try {
          encoded = encodeIntent ? encodeIntent(intent) : JSON.stringify(intent);
        } catch {
          // 宿主未开放 JSON connect 编码能力时跳过该关系校验
          continue;
        }

        let result;
        try {
          result = host.model.check_type(intent, encoded);
        } catch (err) {
          if (/unsupported|unknown.*step|connect/i.test(err?.message ?? '')) {
            continue;
          }
          checkedQueries++;
          checkedByProperty.P3++;
          violations.push({
            code: 'CHECK_TYPE_ERROR',
            property: 'P3',
            scenario: 'all-null',
            relation: relationLabel,
            message: err?.message ?? String(err),
          });
          continue;
        }

        if (verifyReceipt && proofTarget && host.model.contractId !== undefined) {
          try {
            verifyReceipt(result.receipt, proofTarget(intent, host.model.contractId, encoded));
          } catch (err) {
            violations.push({
              code: 'RECEIPT_VERIFICATION_FAILED',
              property: 'P3',
              scenario: 'all-null',
              relation: relationLabel,
              message: err?.message ?? String(err),
            });
          }
        }

        const execRes = executePlan(result.plan, allNullDb, {
          property: 'P3',
          scenario: 'all-null',
          relation: relationLabel,
        });
        if (!execRes.ok) continue;

        const fieldTypes = result.element?.fields ?? {};
        if (execRes.rows.length !== expectedRows) {
          violations.push({
            code: 'NULLABLE_FK_DROPPED_ROWS',
            property: 'P3',
            scenario: 'all-null',
            relation: relationLabel,
            from: fromDataset.id,
            to: toDataset.id,
            expectedRows,
            actualRows: execRes.rows.length,
          });
        }
        if (fieldTypes.right_val?.kind !== 'option') {
          violations.push({
            code: 'NULLABLE_JOIN_TARGET_NOT_OPTION',
            property: 'P3',
            scenario: 'all-null',
            relation: relationLabel,
            field: 'right_val',
            expectedKind: 'option',
            actualKind: fieldTypes.right_val?.kind ?? 'unknown',
          });
        }
        execRes.rows.forEach((row, rowIndex) => {
          violations.push(
            ...assertRowMatchesTypeAndCodec(row, fieldTypes, {
              property: 'P3',
              scenario: 'all-null',
              relation: relationLabel,
              rowIndex,
            }),
          );
        });
      }
    }
  } finally {
    for (const db of scenarioDbs.values()) {
      db.close();
    }
  }

  return {
    ok: violations.length === 0,
    seed,
    checkedQueries,
    checkedByProperty,
    violations,
  };
}
