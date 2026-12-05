// Deterministic signature subtyping checks between model import signatures (Wasm / contract)
// and source provider signatures (catalog + exceptions + optional SQLite data verification).

import { DatabaseSync } from 'node:sqlite';

const SCALAR_SUFFIX_RE = /^(?:.*(?:::|\/))?(Bool|Int|Float|String)$/;

// `ontology/src/knowledge.telora` (`compute_type_id`) hashes anonymous `["False", "True"]` Bool enums.
const TELORA_BOOL_SHAPE_ID = 'shape:2fae1baf16bbcd1f32f616100e313d697a3183ef54b76f74fd1c7719f2a5da0b';

const SOURCE_SCALAR_MAP = Object.freeze({
  boolean: 'Bool',
  integer: 'Int',
  long: 'Int',
  float: 'Float',
  double: 'Float',
  string: 'String',
  uuid: 'String',
  datetime: 'String',
  enum: 'String',
});

/**
 * Normalizes module-qualified scalar names (e.g. `std::prelude::Bool`, `std/prelude::Bool`)
 * and Telora's Bool shape hash to bare Telora scalar names (`Bool`, `Int`, `Float`, `String`).
 */
export function normalizeScalar(typeText) {
  if (typeof typeText !== 'string') {
    throw new Error(`Expected scalar type string, got ${typeof typeText}`);
  }
  const trimmed = typeText.trim();
  if (trimmed === TELORA_BOOL_SHAPE_ID) {
    return 'Bool';
  }
  const match = SCALAR_SUFFIX_RE.exec(trimmed);
  return match ? match[1] : trimmed;
}

export function mapSourceScalar(rawType) {
  if (typeof rawType !== 'string' || !Object.hasOwn(SOURCE_SCALAR_MAP, rawType)) {
    throw new Error(`Unknown source scalar type: ${String(rawType)}`);
  }
  return SOURCE_SCALAR_MAP[rawType];
}

function extractWireValue(wire) {
  if (typeof wire === 'object' && wire !== null) {
    const values = Object.values(wire);
    return values.length > 0 ? String(values[0]) : '';
  }
  return String(wire);
}

function walkWasmRelationKey(key, fromFieldMap, toFieldMap, fromColumns, toColumns) {
  if (!key || typeof key !== 'object') {
    throw new Error(`Invalid Wasm relation key node: ${JSON.stringify(key)}`);
  }
  if (key.op === 'eq') {
    fromColumns.push(fromFieldMap.get(key.from) ?? key.from);
    toColumns.push(toFieldMap.get(key.to) ?? key.to);
    return;
  }
  if (key.op === 'and' || key.op === 'or' || key.op === 'prefer') {
    for (const child of key.inputs ?? []) {
      walkWasmRelationKey(child, fromFieldMap, toFieldMap, fromColumns, toColumns);
    }
    return;
  }
  throw new Error(`Unsupported Wasm relation key op: ${String(key.op)}`);
}

function walkContractRelationKey(key, fromColumns, toColumns) {
  if (!key || typeof key !== 'object') {
    throw new Error(`Invalid contract relation key node: ${JSON.stringify(key)}`);
  }
  if (key.Eq) {
    fromColumns.push(key.Eq.from_column);
    toColumns.push(key.Eq.to_column);
    return;
  }
  for (const op of ['And', 'Or', 'Prefer']) {
    if (Object.hasOwn(key, op)) {
      const children = Array.isArray(key[op])
        ? key[op]
        : key[op] && typeof key[op] === 'object'
          ? Object.values(key[op])
          : [];
      for (const child of children) {
        walkContractRelationKey(child, fromColumns, toColumns);
      }
      return;
    }
  }
  throw new Error(`Unsupported contract relation key shape: ${JSON.stringify(Object.keys(key))}`);
}

/**
 * Extracts the model import signature directly from a compiled Wasm module's
 * `telora.build.information` custom section without instantiating Wasm.
 */
export function extractImportSignatureFromWasm(wasmBytes) {
  const mod = new WebAssembly.Module(wasmBytes);
  const sections = WebAssembly.Module.customSections(mod, 'telora.build.information');
  if (sections.length === 0) {
    throw new Error('Wasm module is missing custom section "telora.build.information"');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(sections[0]);
  const buildInfo = JSON.parse(text);
  const instructions = buildInfo?.entries?.['ontology.knowledge']?.data?.instructions;
  if (!Array.isArray(instructions)) {
    throw new Error('Wasm build info is missing entries["ontology.knowledge"].data.instructions');
  }

  const datasets = [];
  let rawCapabilities = null;

  for (const instr of instructions) {
    if (!Array.isArray(instr) || instr.length < 2) continue;
    const [tag, payload] = instr;
    if (tag === 'dataset') {
      datasets.push({
        id: payload.id,
        table: payload.source,
        grain: payload.grain ?? [],
        clock: payload.clock ?? null,
        fields: (payload.fields ?? []).map((f) => ({
          name: f.name,
          column: f.column,
          scalar: normalizeScalar(f.storage_type),
          nullable: Boolean(f.nullable),
        })),
        roles: payload.roles ?? [],
      });
    } else if (tag === 'capabilities') {
      rawCapabilities = payload;
    }
  }

  const datasetMap = new Map(datasets.map((ds) => [ds.id, ds]));
  const fieldMapsByDataset = new Map(
    datasets.map((ds) => [ds.id, new Map(ds.fields.map((f) => [f.name, f]))]),
  );

  const dimensions = (rawCapabilities?.dimensions ?? []).map((d) => {
    const field = fieldMapsByDataset.get(d.dataset)?.get(d.field);
    return {
      dataset: d.dataset,
      id: d.id,
      column: field?.column ?? d.field,
      halfOpen: Boolean(d.half_open),
      wires: (d.canonical_values ?? []).flatMap((v) => (v.wires ?? []).map(extractWireValue)),
    };
  });

  const relations = (rawCapabilities?.relations ?? []).map((r) => {
    const fromFieldNamesToCols = new Map(
      (datasetMap.get(r.from_dataset)?.fields ?? []).map((f) => [f.name, f.column]),
    );
    const toFieldNamesToCols = new Map(
      (datasetMap.get(r.to_dataset)?.fields ?? []).map((f) => [f.name, f.column]),
    );
    const fromColumns = [];
    const toColumns = [];
    walkWasmRelationKey(r.key, fromFieldNamesToCols, toFieldNamesToCols, fromColumns, toColumns);
    return {
      id: r.id,
      fromDataset: r.from_dataset,
      toDataset: r.to_dataset,
      fromCardinality: r.cardinality.from,
      toCardinality: r.cardinality.to,
      fromColumns,
      toColumns,
    };
  });

  return { datasets, dimensions, relations };
}

export function extractImportSignatureFromContract(contractJson) {
  const model = contractJson?.model;
  if (!model || !Array.isArray(model.datasets)) {
    throw new Error('Invalid generation contract: missing model.datasets');
  }

  const datasets = model.datasets.map((ds) => ({
    id: ds.id,
    table: ds.table,
    grain: ds.grain ?? [],
    fields: (ds.fields ?? []).map((f) => ({
      name: f.name,
      column: f.column,
      scalar: normalizeScalar(f.scalar),
      nullable: Boolean(f.nullable),
    })),
    roles: [],
  }));

  const dimensions = (model.dimensions ?? []).map((d) => ({
    dataset: d.dataset,
    id: d.id,
    column: d.column,
    halfOpen: Boolean(d.half_open),
    wires: (d.values ?? []).flatMap((v) => (v.wires ?? []).map(extractWireValue)),
  }));

  const relations = (model.relations ?? []).map((r) => {
    const fromColumns = [];
    const toColumns = [];
    walkContractRelationKey(r.key, fromColumns, toColumns);
    return {
      id: r.id,
      fromDataset: r.from_dataset,
      toDataset: r.to_dataset,
      fromCardinality: r.cardinality.from,
      toCardinality: r.cardinality.to,
      fromColumns,
      toColumns,
    };
  });

  return { datasets, dimensions, relations };
}

export function extractProviderSignatureFromCatalog(catalogJson, exceptionsJson = {}) {
  if (!catalogJson || !Array.isArray(catalogJson.datasets)) {
    throw new Error('Invalid source catalog: missing datasets array');
  }

  const enumRecoveries = exceptionsJson?.enum_recoveries ?? {};
  const nonNullOverrides = exceptionsJson?.non_null_overrides ?? {};
  const excludedTables = exceptionsJson?.excluded_tables ?? {};
  const legacyNonNullDebt = exceptionsJson?.legacy_non_null_debt ?? {};

  const tables = new Map();

  for (const ds of catalogJson.datasets) {
    const columnMap = new Map();
    for (const f of ds.fields ?? []) {
      const key = `${ds.table}.${f.name}`;
      let enumWires = null;
      if (Array.isArray(enumRecoveries[key]?.values)) {
        enumWires = enumRecoveries[key].values.map((v) => String(v.value));
      } else if (f.properties?.['dte.enum.values'] != null && f.properties['dte.enum.values'] !== '') {
        const rawEnum = f.properties['dte.enum.values'];
        let parsed;
        try {
          parsed = typeof rawEnum === 'string' ? JSON.parse(rawEnum) : rawEnum;
        } catch (err) {
          throw new Error(`Failed to parse dte.enum.values for ${key}: ${err.message}`);
        }
        if (!Array.isArray(parsed)) {
          throw new Error(`Expected array for dte.enum.values on ${key}`);
        }
        enumWires = parsed.map((v) => String(v.value));
      } else if (Array.isArray(f.type?.symbols)) {
        enumWires = f.type.symbols.map((s) => String(s));
      }

      columnMap.set(f.name, {
        column: f.name,
        rawType: f.type?.type,
        scalar: mapSourceScalar(f.type?.type),
        nullable: f.nullable === 'Y',
        isPK: f.isPK === 'Y',
        enumWires,
      });
    }
    tables.set(ds.table, columnMap);
  }

  return {
    tables,
    nonNullOverrides,
    excludedTables,
    legacyNonNullDebt,
  };
}

export function checkImportAgainstContract(wasmSig, contractSig) {
  const findings = [];
  const wasmById = new Map(wasmSig.datasets.map((ds) => [ds.id, ds]));
  const contractById = new Map(contractSig.datasets.map((ds) => [ds.id, ds]));

  for (const [id, wDs] of wasmById) {
    const cDs = contractById.get(id);
    if (!cDs) {
      findings.push({
        code: 'WASM_CONTRACT_DRIFT',
        dataset: id,
        table: wDs.table,
        message: `Dataset "${id}" exists in Wasm but is missing from contract`,
      });
      continue;
    }

    if (wDs.table !== cDs.table) {
      findings.push({
        code: 'WASM_CONTRACT_DRIFT',
        dataset: id,
        table: wDs.table,
        contractTable: cDs.table,
        message: `Dataset "${id}" table differs: Wasm="${wDs.table}" vs contract="${cDs.table}"`,
      });
    }

    const wasmCols = new Map(wDs.fields.map((f) => [f.column, f]));
    const contractCols = new Map(cDs.fields.map((f) => [f.column, f]));

    for (const [col, wf] of wasmCols) {
      const cf = contractCols.get(col);
      if (!cf) {
        findings.push({
          code: 'WASM_CONTRACT_DRIFT',
          dataset: id,
          table: wDs.table,
          column: col,
          message: `Column "${wDs.table}.${col}" (dataset "${id}") exists in Wasm but is missing from contract`,
        });
        continue;
      }
      if (wf.scalar !== cf.scalar) {
        findings.push({
          code: 'WASM_CONTRACT_DRIFT',
          dataset: id,
          table: wDs.table,
          column: col,
          wasmScalar: wf.scalar,
          contractScalar: cf.scalar,
          message: `Column "${wDs.table}.${col}" scalar differs: Wasm="${wf.scalar}" vs contract="${cf.scalar}"`,
        });
      }
      if (wf.nullable !== cf.nullable) {
        findings.push({
          code: 'WASM_CONTRACT_DRIFT',
          dataset: id,
          table: wDs.table,
          column: col,
          wasmNullable: wf.nullable,
          contractNullable: cf.nullable,
          message: `Column "${wDs.table}.${col}" nullable differs: Wasm=${wf.nullable} vs contract=${cf.nullable}`,
        });
      }
    }

    for (const [col] of contractCols) {
      if (!wasmCols.has(col)) {
        findings.push({
          code: 'WASM_CONTRACT_DRIFT',
          dataset: id,
          table: cDs.table,
          column: col,
          message: `Column "${cDs.table}.${col}" (dataset "${id}") exists in contract but is missing from Wasm`,
        });
      }
    }
  }

  for (const [id, cDs] of contractById) {
    if (!wasmById.has(id)) {
      findings.push({
        code: 'WASM_CONTRACT_DRIFT',
        dataset: id,
        table: cDs.table,
        message: `Dataset "${id}" exists in contract but is missing from Wasm`,
      });
    }
  }

  return findings;
}

function splitTableColumnKey(key) {
  const dotIdx = key.indexOf('.');
  if (dotIdx <= 0 || dotIdx === key.length - 1) {
    return { table: key, column: null };
  }
  return { table: key.slice(0, dotIdx), column: key.slice(dotIdx + 1) };
}

function tallyByCode(items) {
  const counts = {};
  for (const item of items) {
    counts[item.code] = (counts[item.code] ?? 0) + 1;
  }
  return counts;
}

function collectTablesWithErrors(errors) {
  const tables = new Set();
  for (const err of errors) {
    if (err.table) tables.add(err.table);
    if (err.fromTable) tables.add(err.fromTable);
    if (err.toTable) tables.add(err.toTable);
  }
  return [...tables].sort();
}

export function checkSourceLink(importSig, providerSig) {
  const errors = [];
  const warnings = [];

  const nonNullOverrides = providerSig.nonNullOverrides ?? {};
  const excludedTables = providerSig.excludedTables ?? {};
  const legacyNonNullDebt = providerSig.legacyNonNullDebt ?? {};

  let staleEntries = 0;

  const datasetsById = new Map();
  const datasetsByTable = new Map();
  for (const ds of importSig.datasets) {
    datasetsById.set(ds.id, ds);
    if (!datasetsByTable.has(ds.table)) {
      datasetsByTable.set(ds.table, []);
    }
    datasetsByTable.get(ds.table).push(ds);
  }

  for (const [table, datasets] of datasetsByTable) {
    if (!providerSig.tables.has(table)) {
      errors.push({
        code: 'MISSING_SOURCE_TABLE',
        table,
        datasets: datasets.map((d) => d.id),
        message: `Model table "${table}" (datasets: ${datasets.map((d) => d.id).join(', ')}) is missing from source catalog`,
      });
    }
  }

  const unmodeledTables = new Set(
    [...providerSig.tables.keys()].filter((table) => !datasetsByTable.has(table)),
  );
  const excludedTableSet = new Set(Object.keys(excludedTables));

  for (const table of unmodeledTables) {
    if (!excludedTableSet.has(table)) {
      errors.push({
        code: 'UNMODELED_SOURCE_TABLE',
        table,
        message: `Source catalog table "${table}" is neither modeled nor listed in excluded_tables`,
      });
    }
  }

  for (const table of excludedTableSet) {
    if (!unmodeledTables.has(table)) {
      const reason = !providerSig.tables.has(table)
        ? 'table missing from source catalog'
        : 'table is modeled in import signature';
      staleEntries++;
      errors.push({
        code: 'STALE_EXCLUDED_TABLE',
        table,
        reason,
        message: `Stale excluded_tables entry "${table}": ${reason}`,
      });
    }
  }

  // Aggregate model physical columns by (table, column) across datasets sharing a table.
  const modelColsByKey = new Map();
  const seenMissingCol = new Set();
  const seenScalarMismatch = new Set();

  for (const ds of importSig.datasets) {
    const sourceTable = providerSig.tables.get(ds.table);
    for (const field of ds.fields) {
      const key = `${ds.table}.${field.column}`;
      let entry = modelColsByKey.get(key);
      if (!entry) {
        entry = {
          table: ds.table,
          column: field.column,
          datasets: [],
          anyNonNull: false,
          scalars: new Set(),
        };
        modelColsByKey.set(key, entry);
      }
      if (!entry.datasets.includes(ds.id)) {
        entry.datasets.push(ds.id);
      }
      if (!field.nullable) {
        entry.anyNonNull = true;
      }
      entry.scalars.add(field.scalar);

      if (!sourceTable) continue;

      const sourceCol = sourceTable.get(field.column);
      if (!sourceCol) {
        if (!seenMissingCol.has(key)) {
          seenMissingCol.add(key);
          errors.push({
            code: 'MISSING_SOURCE_COLUMN',
            table: ds.table,
            column: field.column,
            dataset: ds.id,
            field: field.name,
            message: `Model column "${key}" (dataset "${ds.id}") is missing from source catalog`,
          });
        }
        continue;
      }

      if (field.scalar !== sourceCol.scalar) {
        const mismatchKey = `${key}:${field.scalar}`;
        if (!seenScalarMismatch.has(mismatchKey)) {
          seenScalarMismatch.add(mismatchKey);
          errors.push({
            code: 'SCALAR_TYPE_MISMATCH',
            table: ds.table,
            column: field.column,
            dataset: ds.id,
            modelScalar: field.scalar,
            sourceScalar: sourceCol.scalar,
            sourceRawType: sourceCol.rawType,
            message: `Scalar type mismatch on "${key}": model=${field.scalar} vs source=${sourceCol.scalar} (${sourceCol.rawType})`,
          });
        }
      }
    }
  }

  let physicalColumnsChecked = 0;
  const requiredNonNull = new Map();
  for (const [key, modelCol] of modelColsByKey) {
    const sourceCol = providerSig.tables.get(modelCol.table)?.get(modelCol.column);
    if (!sourceCol) continue;

    physicalColumnsChecked++;
    const modelNullable = !modelCol.anyNonNull;

    if (sourceCol.nullable === true && modelCol.anyNonNull === true) {
      requiredNonNull.set(key, modelCol);
    } else if (sourceCol.nullable === false && modelNullable === true) {
      warnings.push({
        code: 'NULLABILITY_WIDENING',
        table: modelCol.table,
        column: modelCol.column,
        datasets: modelCol.datasets,
        message: `Nullability widening on "${key}": source is non-null but model declares nullable`,
      });
    }
  }

  const overrideKeys = new Set(Object.keys(nonNullOverrides));
  const debtKeys = new Set(Object.keys(legacyNonNullDebt));

  // Called only when `key` is known not to be in `requiredNonNull` (R).
  const diagnoseNotInRequired = (key) => {
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    if (!sourceCol) return 'column missing from source catalog';
    if (sourceCol.nullable === false) return 'source column is already non-null';
    const modelCol = modelColsByKey.get(key);
    if (!modelCol) return 'column no longer exists in model';
    return 'model already marks column nullable';
  };

  for (const [key, modelCol] of requiredNonNull) {
    if (!overrideKeys.has(key) && !debtKeys.has(key)) {
      errors.push({
        code: 'NULLABILITY_NARROWING',
        table: modelCol.table,
        column: modelCol.column,
        datasets: modelCol.datasets,
        message: `Nullability narrowing on "${key}": source allows NULL but model declares non-null`,
      });
    }
  }

  let nonNullOverridesActive = 0;
  for (const key of overrideKeys) {
    if (requiredNonNull.has(key)) {
      nonNullOverridesActive++;
    } else {
      const { table, column } = splitTableColumnKey(key);
      const reason = diagnoseNotInRequired(key);
      staleEntries++;
      errors.push({
        code: 'STALE_OVERRIDE',
        table,
        column,
        key,
        reason,
        message: `Stale non_null_override "${key}": ${reason}`,
      });
    }
  }

  for (const key of debtKeys) {
    if (overrideKeys.has(key) || !requiredNonNull.has(key)) {
      const { table, column } = splitTableColumnKey(key);
      const reason = overrideKeys.has(key)
        ? 'already covered by non_null_overrides'
        : diagnoseNotInRequired(key);
      staleEntries++;
      errors.push({
        code: 'STALE_DEBT',
        table,
        column,
        key,
        reason,
        message: `Stale legacy_non_null_debt "${key}": ${reason}`,
      });
    }
  }

  const dimsWithWiresByKey = new Map();
  for (const dim of importSig.dimensions ?? []) {
    if (!dim.wires || dim.wires.length === 0) continue;
    const ds = datasetsById.get(dim.dataset);
    if (!ds) continue;
    const key = `${ds.table}.${dim.column}`;
    if (!dimsWithWiresByKey.has(key)) {
      dimsWithWiresByKey.set(key, []);
    }
    dimsWithWiresByKey.get(key).push(dim);
  }

  let enumColumnsTotal = 0;
  let enumColumnsWithValues = 0;
  let enumColumnsMatched = 0;

  for (const [table, colMap] of providerSig.tables) {
    for (const [colName, sourceCol] of colMap) {
      if (sourceCol.enumWires === null) continue;
      enumColumnsTotal++;
      const key = `${table}.${colName}`;
      const matchingDims = dimsWithWiresByKey.get(key);
      if (!matchingDims || matchingDims.length === 0) continue;

      enumColumnsWithValues++;
      const unionWires = new Set();
      for (const dim of matchingDims) {
        for (const w of dim.wires) {
          unionWires.add(w);
        }
      }

      const missing = [];
      const seenSource = new Set();
      for (const w of sourceCol.enumWires) {
        if (seenSource.has(w)) continue;
        seenSource.add(w);
        if (!unionWires.has(w)) {
          missing.push(w);
        }
      }

      if (missing.length === 0) {
        enumColumnsMatched++;
      } else {
        errors.push({
          code: 'MISSING_ENUM_WIRE',
          table,
          column: colName,
          dimensions: matchingDims.map((d) => `${d.dataset}.${d.id}`),
          missingWires: missing,
          message: `Missing enum wires on "${key}": [${missing.join(', ')}]`,
        });
      }
    }
  }

  const fieldNullableByDataset = new Map();
  for (const ds of importSig.datasets) {
    fieldNullableByDataset.set(
      ds.id,
      new Map(ds.fields.map((f) => [f.column, Boolean(f.nullable)])),
    );
  }

  for (const rel of importSig.relations ?? []) {
    const fromDs = datasetsById.get(rel.fromDataset);
    const toDs = datasetsById.get(rel.toDataset);
    const fromNullMap = fieldNullableByDataset.get(rel.fromDataset);
    const toNullMap = fieldNullableByDataset.get(rel.toDataset);

    const nullableFromColumns = (rel.fromColumns ?? []).filter(
      (col) => fromNullMap?.get(col) === true,
    );
    const nullableToColumns = (rel.toColumns ?? []).filter(
      (col) => toNullMap?.get(col) === true,
    );

    const violatesFrom = nullableFromColumns.length > 0 && rel.toCardinality === 'One';
    const violatesTo = nullableToColumns.length > 0 && rel.fromCardinality === 'One';

    if (violatesFrom || violatesTo) {
      errors.push({
        code: 'NULLABLE_FK_WITH_ONE_CARDINALITY',
        relation: rel.id,
        fromDataset: rel.fromDataset,
        toDataset: rel.toDataset,
        fromTable: violatesFrom ? fromDs?.table : undefined,
        toTable: violatesTo ? toDs?.table : undefined,
        fromCardinality: rel.fromCardinality,
        toCardinality: rel.toCardinality,
        nullableFromColumns,
        nullableToColumns,
        message: `Relation "${rel.id}" combines nullable join key with One cardinality`,
      });
    }
  }

  const errorsByCode = tallyByCode(errors);
  const warningsByCode = tallyByCode(warnings);
  const tablesWithErrors = collectTablesWithErrors(errors);

  return {
    ok: errors.length === 0,
    summary: {
      tablesInCatalog: providerSig.tables.size,
      tablesInModel: datasetsByTable.size,
      datasetsInModel: importSig.datasets.length,
      physicalColumnsChecked,
      nullabilityNarrowing: errorsByCode.NULLABILITY_NARROWING ?? 0,
      nullabilityWidening: warningsByCode.NULLABILITY_WIDENING ?? 0,
      nonNullOverridesActive,
      staleEntries,
      enumColumnsTotal,
      enumColumnsWithValues,
      enumColumnsMatched,
      missingEnumWires: errorsByCode.MISSING_ENUM_WIRE ?? 0,
      nullableFkOneCardinality: errorsByCode.NULLABLE_FK_WITH_ONE_CARDINALITY ?? 0,
      errorCount: errors.length,
      warningCount: warnings.length,
      errorsByCode,
      warningsByCode,
      tablesWithErrors,
    },
    errors,
    warnings,
  };
}

function quoteSqliteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

export function verifySqliteAgainstSignature(sqlitePath, importSig, providerSig = {}) {
  const errors = [];
  let checkedColumns = 0;
  const nonNullOverrides = providerSig?.nonNullOverrides ?? {};

  // Deduplicate (table, column) requirements across datasets and overrides.
  const requiredByTable = new Map();
  const ensureCol = (table, column) => {
    if (!requiredByTable.has(table)) {
      requiredByTable.set(table, new Map());
    }
    const cols = requiredByTable.get(table);
    if (!cols.has(column)) {
      cols.set(column, { isModelNonNull: false, isOverride: false });
    }
    return cols.get(column);
  };

  for (const ds of importSig.datasets ?? []) {
    for (const field of ds.fields ?? []) {
      const entry = ensureCol(ds.table, field.column);
      if (!field.nullable) {
        entry.isModelNonNull = true;
      }
    }
  }

  for (const key of Object.keys(nonNullOverrides)) {
    const { table, column } = splitTableColumnKey(key);
    if (!column) continue;
    const entry = ensureCol(table, column);
    entry.isOverride = true;
  }

  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'")
      .all();
    const sqliteTables = new Set(tableRows.map((r) => r.name));

    for (const [table, colsMap] of requiredByTable) {
      if (!sqliteTables.has(table)) {
        errors.push({
          code: 'MISSING_SQLITE_TABLE',
          table,
          message: `SQLite database is missing table "${table}"`,
        });
        continue;
      }

      const infoRows = db.prepare(`PRAGMA table_info(${quoteSqliteIdent(table)})`).all();
      const sqliteCols = new Set(infoRows.map((r) => r.name));

      for (const [column, flags] of colsMap) {
        if (!sqliteCols.has(column)) {
          errors.push({
            code: 'MISSING_SQLITE_COLUMN',
            table,
            column,
            message: `SQLite table "${table}" is missing column "${column}"`,
          });
          continue;
        }

        if (!flags.isOverride && !flags.isModelNonNull) continue;

        checkedColumns++;
        const row = db
          .prepare(
            `SELECT count(*) AS n FROM ${quoteSqliteIdent(table)} WHERE ${quoteSqliteIdent(column)} IS NULL`,
          )
          .get();
        const nullCount = Number(row?.n ?? 0);
        if (nullCount > 0) {
          if (flags.isOverride) {
            errors.push({
              code: 'OVERRIDE_FALSIFIED_BY_DATA',
              table,
              column,
              nullCount,
              message: `non_null_override "${table}.${column}" falsified by SQLite data (${nullCount} NULL rows)`,
            });
          } else {
            errors.push({
              code: 'MODEL_NON_NULL_FALSIFIED_BY_DATA',
              table,
              column,
              nullCount,
              message: `Model non-null column "${table}.${column}" falsified by SQLite data (${nullCount} NULL rows)`,
            });
          }
        }
      }
    }
  } finally {
    db.close();
  }

  return {
    ok: errors.length === 0,
    checkedColumns,
    errors,
  };
}
