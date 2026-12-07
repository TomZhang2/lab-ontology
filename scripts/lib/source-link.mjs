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

export const SOURCE_UNIT_MAP = Object.freeze({
  'bits_per_second|bit_rate': Object.freeze({ symbol: 'bit/s', quantity: 'bit_rate', scale: 1 }),
  'bytes_per_second|byte_rate': Object.freeze({ symbol: 'byte/s', quantity: 'data_rate', scale: 1 }),
  'byte|data_size': Object.freeze({ symbol: 'byte', quantity: 'data_size', scale: 1 }),
  'day|time': Object.freeze({ symbol: 'day', quantity: 'time', scale: 86400 }),
  'decibel_milliwatt|power_level': Object.freeze({ symbol: 'dBm', quantity: 'power_level', scale: 1 }),
  'degree_celsius|thermodynamic_temperature': Object.freeze({
    symbol: '°C',
    quantity: 'thermodynamic_temperature',
    scale: 1,
  }),
  'gigabits_per_second|bit_rate': Object.freeze({
    symbol: 'Gbit/s',
    quantity: 'bit_rate',
    scale: 1000000000,
  }),
  'hertz|frequency': Object.freeze({ symbol: 'Hz', quantity: 'frequency', scale: 1 }),
  'kilobits_per_second|bit_rate': Object.freeze({
    symbol: 'kbit/s',
    quantity: 'bit_rate',
    scale: 1000,
  }),
  'kilobyte|data_size': Object.freeze({ symbol: 'KB', quantity: 'data_size', scale: 1000 }),
  'megabits_per_second|bit_rate': Object.freeze({
    symbol: 'Mbit/s',
    quantity: 'bit_rate',
    scale: 1000000,
  }),
  'megabyte|data_size': Object.freeze({ symbol: 'MB', quantity: 'data_size', scale: 1000000 }),
  'millisecond|time': Object.freeze({ symbol: 'ms', quantity: 'time', scale: 0.001 }),
  'one|ratio': Object.freeze({ symbol: '1', quantity: 'ratio', scale: 1 }),
  'percent|ratio': Object.freeze({ symbol: '%', quantity: 'ratio', scale: 0.01 }),
  'watt|power': Object.freeze({ symbol: 'W', quantity: 'power', scale: 1 }),
});

export function mapSourceScalar(rawType) {
  if (typeof rawType !== 'string' || !Object.hasOwn(SOURCE_SCALAR_MAP, rawType)) {
    throw new Error(`Unknown source scalar type: ${String(rawType)}`);
  }
  return SOURCE_SCALAR_MAP[rawType];
}

/**
 * Maps a source catalog `(unitName, unitType)` pair to a canonical unit descriptor,
 * returning `null` when both inputs are empty and throwing on unknown pairs.
 */
export function mapSourceUnit(unitName, unitType) {
  const nameEmpty = unitName == null || unitName === '';
  const typeEmpty = unitType == null || unitType === '';
  if (nameEmpty && typeEmpty) {
    return null;
  }
  const key = `${unitName ?? ''}|${unitType ?? ''}`;
  if (!Object.hasOwn(SOURCE_UNIT_MAP, key)) {
    throw new Error(`Unknown source unit: ${String(unitName)} / ${String(unitType)}`);
  }
  return { ...SOURCE_UNIT_MAP[key] };
}

/**
 * Validates and normalizes a unit object to `{ symbol, quantity, scale }`, or `null`.
 */
export function normalizeUnit(unit) {
  if (unit == null) {
    return null;
  }
  if (typeof unit !== 'object') {
    throw new Error(`Expected unit object or null, got ${typeof unit}`);
  }
  if (typeof unit.symbol !== 'string' || unit.symbol.trim().length === 0) {
    throw new Error(`Invalid unit symbol: ${String(unit.symbol)}`);
  }
  if (typeof unit.quantity !== 'string' || unit.quantity.trim().length === 0) {
    throw new Error(`Invalid unit quantity: ${String(unit.quantity)}`);
  }
  if (typeof unit.scale !== 'number' || !Number.isFinite(unit.scale) || unit.scale <= 0) {
    throw new Error(`Invalid unit scale: ${String(unit.scale)}`);
  }
  return {
    symbol: String(unit.symbol),
    quantity: String(unit.quantity),
    scale: Number(unit.scale),
  };
}

function unitsEqual(a, b) {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return a.symbol === b.symbol && a.quantity === b.quantity && a.scale === b.scale;
}

function formatUnit(u) {
  return u ? `${u.symbol} (${u.quantity}, scale=${u.scale})` : 'null';
}

function unitSignatureKey(u) {
  return u ? `${u.symbol}|${u.quantity}|${u.scale}` : 'null';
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
          unit: normalizeUnit(f.unit),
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
      unit: normalizeUnit(f.unit),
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
  const unitOverrides = exceptionsJson?.unit_overrides ?? {};
  const legacyUnitDebt = exceptionsJson?.legacy_unit_debt ?? {};
  const unitUnconfirmed = exceptionsJson?.unit_unconfirmed ?? {};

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
        unit: mapSourceUnit(f.unitName, f.unitType),
        rawUnitName: f.unitName ?? null,
        rawUnitType: f.unitType ?? null,
      });
    }
    tables.set(ds.table, columnMap);
  }

  return {
    tables,
    nonNullOverrides,
    excludedTables,
    legacyNonNullDebt,
    unitOverrides,
    legacyUnitDebt,
    unitUnconfirmed,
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
      const wasmUnit = normalizeUnit(wf.unit);
      const contractUnit = normalizeUnit(cf.unit);
      if (!unitsEqual(wasmUnit, contractUnit)) {
        findings.push({
          code: 'WASM_CONTRACT_DRIFT',
          dataset: id,
          table: wDs.table,
          column: col,
          wasmUnit,
          contractUnit,
          message: `Column "${wDs.table}.${col}" unit differs: Wasm=${formatUnit(wasmUnit)} vs contract=${formatUnit(contractUnit)}`,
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
  const unitOverrides = providerSig.unitOverrides ?? {};
  const legacyUnitDebt = providerSig.legacyUnitDebt ?? {};
  const unitUnconfirmed = providerSig.unitUnconfirmed ?? {};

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
          unitMap: new Map(),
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
      const fieldUnit = normalizeUnit(field.unit);
      const fieldUnitKey = unitSignatureKey(fieldUnit);
      if (!entry.unitMap.has(fieldUnitKey)) {
        entry.unitMap.set(fieldUnitKey, { unit: fieldUnit, datasets: [] });
      }
      const unitBucket = entry.unitMap.get(fieldUnitKey);
      if (!unitBucket.datasets.includes(ds.id)) {
        unitBucket.datasets.push(ds.id);
      }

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
  let unitColumnsInSource = 0;
  let unitColumnsMatched = 0;
  let modelOnlyUnits = 0;
  const requiredNonNull = new Map();
  const missingUnitMap = new Map();
  const mismatchUnitMap = new Map();
  const modelOnlyUnitMap = new Map();
  const conflictingUnitCols = new Set();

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

    if (modelCol.unitMap.size > 1) {
      conflictingUnitCols.add(key);
      const units = [...modelCol.unitMap.values()].map((u) => ({
        unit: u.unit,
        datasets: u.datasets,
      }));
      errors.push({
        code: 'MODEL_UNIT_CONFLICT',
        table: modelCol.table,
        column: modelCol.column,
        datasets: modelCol.datasets,
        units,
        message: `Model column "${key}" has conflicting units across datasets: ${units.map((u) => `${formatUnit(u.unit)} [${u.datasets.join(', ')}]`).join(' vs ')}`,
      });
    } else {
      const onlyBucket = modelCol.unitMap.values().next().value;
      const modelUnit = onlyBucket ? onlyBucket.unit : null;
      const sourceUnit = sourceCol.unit ?? null;
      if (sourceUnit !== null) {
        unitColumnsInSource++;
        if (modelUnit === null) {
          missingUnitMap.set(key, { modelCol, sourceCol, kind: 'omit' });
        } else if (!unitsEqual(modelUnit, sourceUnit)) {
          mismatchUnitMap.set(key, { modelCol, sourceCol, modelUnit, kind: 'mismatch' });
        } else {
          unitColumnsMatched++;
        }
      } else if (modelUnit !== null) {
        modelOnlyUnits++;
        modelOnlyUnitMap.set(key, { modelCol, sourceCol, modelUnit, kind: 'model_only' });
      }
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

  const requiredUnit = new Map([...missingUnitMap, ...mismatchUnitMap, ...modelOnlyUnitMap]);
  const unitOverrideKeys = new Set(Object.keys(unitOverrides));
  const unitDebtKeys = new Set(Object.keys(legacyUnitDebt));

  const isValidUnitLedgerEntry = (entry, required) => {
    if (entry?.kind != null && entry.kind !== required.kind) {
      return false;
    }
    if (required.kind === 'model_only' && entry?.assumed_unit != null) {
      return unitsEqual(normalizeUnit(entry.assumed_unit), required.modelUnit);
    }
    return true;
  };

  const isCoveredByUnitLedger = (key, required) => {
    if (unitOverrideKeys.has(key)) {
      return isValidUnitLedgerEntry(unitOverrides[key], required);
    }
    if (unitDebtKeys.has(key)) {
      return isValidUnitLedgerEntry(legacyUnitDebt[key], required);
    }
    return false;
  };

  for (const [key, required] of requiredUnit) {
    if (isCoveredByUnitLedger(key, required)) continue;
    const { modelCol, sourceCol, modelUnit, kind } = required;
    if (kind === 'omit') {
      errors.push({
        code: 'MISSING_MODEL_UNIT',
        table: modelCol.table,
        column: modelCol.column,
        datasets: modelCol.datasets,
        sourceUnit: sourceCol.unit,
        message: `Missing model unit on "${key}": source has ${formatUnit(sourceCol.unit)} but model declares none`,
      });
    } else if (kind === 'mismatch') {
      errors.push({
        code: 'UNIT_MISMATCH',
        table: modelCol.table,
        column: modelCol.column,
        datasets: modelCol.datasets,
        sourceUnit: sourceCol.unit,
        modelUnit,
        message: `Unit mismatch on "${key}": model=${formatUnit(modelUnit)} vs source=${formatUnit(sourceCol.unit)}`,
      });
    } else {
      errors.push({
        code: 'MODEL_ONLY_UNIT',
        table: modelCol.table,
        column: modelCol.column,
        datasets: modelCol.datasets,
        modelUnit,
        message: `Unverified model-only unit on "${key}": model declares ${formatUnit(modelUnit)} while source catalog declares none`,
      });
    }
  }

  const diagnoseUnitNotInRequired = (key, entry) => {
    if (requiredUnit.has(key)) {
      const required = requiredUnit.get(key);
      if (entry?.kind != null && entry.kind !== required.kind) {
        return `entry kind "${entry.kind}" does not match actual "${required.kind}"`;
      }
      if (required.kind === 'model_only' && entry?.assumed_unit != null) {
        return `assumed_unit ${formatUnit(normalizeUnit(entry.assumed_unit))} does not match model unit ${formatUnit(required.modelUnit)}`;
      }
    }
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    if (!sourceCol) return 'column missing from source catalog';
    const modelCol = modelColsByKey.get(key);
    if (!modelCol) return 'column no longer exists in model';
    if (conflictingUnitCols.has(key) || modelCol.unitMap.size > 1) {
      return 'model column has conflicting units across datasets';
    }
    if (sourceCol.unit == null) return 'neither source nor model declares a unit';
    return 'model unit already matches source unit';
  };

  const pushStaleUnitEntry = (code, label, key, reason) => {
    const { table, column } = splitTableColumnKey(key);
    staleEntries++;
    errors.push({
      code,
      table,
      column,
      key,
      reason,
      message: `Stale ${label} "${key}": ${reason}`,
    });
  };

  let unitOverridesActive = 0;
  for (const key of unitOverrideKeys) {
    const entry = unitOverrides[key];
    if (requiredUnit.has(key) && isValidUnitLedgerEntry(entry, requiredUnit.get(key))) {
      unitOverridesActive++;
    } else {
      pushStaleUnitEntry(
        'STALE_UNIT_OVERRIDE',
        'unit_override',
        key,
        diagnoseUnitNotInRequired(key, entry),
      );
    }
  }

  let unitDebtActive = 0;
  for (const key of unitDebtKeys) {
    const entry = legacyUnitDebt[key];
    if (unitOverrideKeys.has(key)) {
      pushStaleUnitEntry(
        'STALE_UNIT_DEBT',
        'legacy_unit_debt',
        key,
        'already covered by unit_overrides',
      );
    } else if (requiredUnit.has(key) && isValidUnitLedgerEntry(entry, requiredUnit.get(key))) {
      unitDebtActive++;
    } else {
      pushStaleUnitEntry(
        'STALE_UNIT_DEBT',
        'legacy_unit_debt',
        key,
        diagnoseUnitNotInRequired(key, entry),
      );
    }
  }

  // `undeclared`: catalog and model both carry no unit. `disputed`: both carry the same unit
  // while other upstream evidence contradicts it. A ledger entry stops being valid once its premise changes.
  const diagnoseUnconfirmedUnit = (key, entry) => {
    if (entry?.kind !== 'undeclared' && entry?.kind !== 'disputed') {
      return `unknown kind "${String(entry?.kind)}"`;
    }
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    if (!sourceCol) return 'column missing from source catalog';
    const modelCol = modelColsByKey.get(key);
    if (!modelCol) return 'column no longer exists in model';
    if (modelCol.unitMap.size > 1) return 'model column has conflicting units across datasets';
    const modelUnit = modelCol.unitMap.values().next().value.unit;
    const sourceUnit = sourceCol.unit ?? null;
    if (entry.kind === 'undeclared') {
      if (sourceUnit !== null) return 'source catalog now declares a unit';
      if (modelUnit !== null) return 'model now declares a unit';
      return null;
    }
    if (sourceUnit === null || modelUnit === null || !unitsEqual(sourceUnit, modelUnit)) {
      return 'catalog and model no longer agree on a declared unit';
    }
    return null;
  };

  const hasInferenceRecord = (entry) =>
    typeof entry?.reason === 'string' &&
    entry.reason.trim().length > 0 &&
    Array.isArray(entry.inference?.evidence) &&
    entry.inference.evidence.length > 0;

  let unitUnconfirmedActive = 0;
  for (const [key, entry] of Object.entries(unitUnconfirmed)) {
    const staleReason = diagnoseUnconfirmedUnit(key, entry);
    if (staleReason !== null) {
      pushStaleUnitEntry('STALE_UNIT_UNCONFIRMED', 'unit_unconfirmed', key, staleReason);
      continue;
    }
    unitUnconfirmedActive++;
    if (!hasInferenceRecord(entry)) {
      const { table, column } = splitTableColumnKey(key);
      errors.push({
        code: 'UNIT_UNCONFIRMED_NO_RECORD',
        table,
        column,
        key,
        message: `unit_unconfirmed "${key}" lacks reason or inference.evidence`,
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
      unitColumnsInSource,
      unitColumnsMatched,
      missingModelUnits: errorsByCode.MISSING_MODEL_UNIT ?? 0,
      unitMismatches: errorsByCode.UNIT_MISMATCH ?? 0,
      modelUnitConflicts: errorsByCode.MODEL_UNIT_CONFLICT ?? 0,
      unitOverridesActive,
      unitDebtActive,
      unitUnconfirmedActive,
      modelOnlyUnits,
      unverifiedModelOnlyUnits: errorsByCode.MODEL_ONLY_UNIT ?? 0,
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
