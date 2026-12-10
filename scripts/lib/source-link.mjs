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

function encodeKnowledgeSegment(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function readBuildInfoFromWasm(wasmBytes) {
  const mod = new WebAssembly.Module(wasmBytes);
  const sections = WebAssembly.Module.customSections(mod, 'telora.build.information');
  if (sections.length === 0) {
    throw new Error('Wasm module is missing custom section "telora.build.information"');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(sections[0]);
  return JSON.parse(text);
}

/**
 * Extracts the model import signature directly from a compiled Wasm module's
 * `telora.build.information` custom section without instantiating Wasm.
 */
export function extractImportSignatureFromWasm(wasmBytes) {
  const buildInfo = readBuildInfoFromWasm(wasmBytes);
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

export function extractProviderSignatureFromCatalog(
  catalogJson,
  exceptionsJson = {},
  termMappingsJson = null,
) {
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
  const enumOverrides = exceptionsJson?.enum_overrides ?? {};
  const legacyEnumDebt = exceptionsJson?.legacy_enum_debt ?? {};
  const knowledgeCnOverrides = exceptionsJson?.knowledge_cn_overrides ?? {};
  const legacyKnowledgeCnDebt = exceptionsJson?.legacy_knowledge_cn_debt ?? {};
  const termMappings = {
    measures: termMappingsJson?.measures ?? {},
    enumValues: termMappingsJson?.enum_values ?? termMappingsJson?.enumValues ?? {},
    booleanSemantics:
      termMappingsJson?.boolean_semantics ?? termMappingsJson?.booleanSemantics ?? {},
  };

  const tables = new Map();

  for (const ds of catalogJson.datasets) {
    const columnMap = new Map();
    for (const f of ds.fields ?? []) {
      const key = `${ds.table}.${f.name}`;
      let enumSource = null;
      let enumEntries = null;
      if (Array.isArray(enumRecoveries[key]?.values)) {
        enumSource = 'enum_recoveries';
        enumEntries = enumRecoveries[key].values.map((v) => ({
          value: String(v.value),
          valueDesc: v.valueDesc ?? null,
          valueDescCn: v.valueDesc_cn ?? null,
        }));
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
        enumSource = 'dte.enum.values';
        enumEntries = parsed.map((v) => ({
          value: String(v.value),
          valueDesc: v.valueDesc ?? null,
          valueDescCn: v.valueDesc_cn ?? null,
        }));
      } else if (Array.isArray(f.type?.symbols)) {
        enumSource = 'type.symbols';
        enumEntries = f.type.symbols.map((s) => ({
          value: String(s),
          valueDesc: String(s),
          valueDescCn: null,
        }));
      }
      const enumWires = enumEntries ? enumEntries.map((e) => e.value) : null;

      columnMap.set(f.name, {
        column: f.name,
        rawType: f.type?.type,
        scalar: mapSourceScalar(f.type?.type),
        nullable: f.nullable === 'Y',
        isPK: f.isPK === 'Y',
        columnType: f.columnType ?? null,
        businessNameCn: typeof f.businessName_cn === 'string' ? f.businessName_cn.trim() : null,
        descriptionCn: typeof f.description_cn === 'string' ? f.description_cn.trim() : null,
        enumSource,
        enumEntries,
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
    enumOverrides,
    legacyEnumDebt,
    knowledgeCnOverrides,
    legacyKnowledgeCnDebt,
    termMappings,
  };
}

export const MAX_CLOSED_ENUM_VALUES = 64;

const SENTINEL_ENUM_VALUES = new Set(['-1', '--', '']);
const SENTINEL_ENUM_LABELS = new Set(['--', '-', 'N/A', 'n/a', 'null', 'none', '']);

function isValidNonSentinelLabel(label) {
  if (typeof label !== 'string') return false;
  const trimmed = label.trim();
  return trimmed.length > 0 && !SENTINEL_ENUM_LABELS.has(trimmed);
}

function isPureSentinelEnumEntry(entry) {
  if (!entry || !SENTINEL_ENUM_VALUES.has(String(entry.value ?? ''))) return false;
  const desc = String(entry.valueDesc ?? '').trim();
  const descCn = String(entry.valueDescCn ?? '').trim();
  return SENTINEL_ENUM_LABELS.has(desc) && SENTINEL_ENUM_LABELS.has(descCn);
}

/**
 * Determines whether a source catalog column represents a closed enum whose
 * values should be published as canonical enum wires in the model.
 */
export function isClosedCatalogEnum(sourceCol, maxValues = MAX_CLOSED_ENUM_VALUES) {
  if (!Array.isArray(sourceCol?.enumEntries) || sourceCol.enumEntries.length === 0) {
    return false;
  }
  if (sourceCol.enumEntries.length > maxValues) {
    return false;
  }
  const nonSentinelEntries = sourceCol.enumEntries.filter((e) => !isPureSentinelEnumEntry(e));
  if (nonSentinelEntries.length === 0) {
    return false;
  }
  if (sourceCol.enumSource === 'dte.enum.values') {
    return nonSentinelEntries.some((e) => isValidNonSentinelLabel(e.valueDescCn));
  }
  return sourceCol.enumSource === 'enum_recoveries' || sourceCol.enumSource === 'type.symbols';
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
  const enumOverrides = providerSig.enumOverrides ?? {};
  const legacyEnumDebt = providerSig.legacyEnumDebt ?? {};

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
  const requiredUnpublishedEnum = new Map();

  for (const [table, colMap] of providerSig.tables) {
    for (const [colName, sourceCol] of colMap) {
      if (sourceCol.enumWires === null) continue;
      enumColumnsTotal++;
      const key = `${table}.${colName}`;
      const matchingDims = dimsWithWiresByKey.get(key);
      if (!matchingDims || matchingDims.length === 0) {
        const modelCol = modelColsByKey.get(key);
        if (modelCol && isClosedCatalogEnum(sourceCol)) {
          const catalogWires = [
            ...new Set(
              sourceCol.enumEntries
                .filter((e) => !isPureSentinelEnumEntry(e))
                .map((e) => e.value),
            ),
          ];
          requiredUnpublishedEnum.set(key, {
            table,
            column: colName,
            modelCol,
            sourceCol,
            catalogWires,
          });
        }
        continue;
      }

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

  const enumOverrideKeys = new Set(Object.keys(enumOverrides));
  const enumDebtKeys = new Set(Object.keys(legacyEnumDebt));

  for (const [key, required] of requiredUnpublishedEnum) {
    if (!enumOverrideKeys.has(key) && !enumDebtKeys.has(key)) {
      errors.push({
        code: 'UNPUBLISHED_CATALOG_ENUM',
        table: required.table,
        column: required.column,
        datasets: required.modelCol.datasets,
        catalogWires: required.catalogWires,
        valueCount: required.catalogWires.length,
        message: `Unpublished catalog enum on "${key}": model maps column without canonical enum wires (${required.catalogWires.length} catalog values)`,
      });
    }
  }

  const diagnoseEnumNotInRequired = (key) => {
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    if (!sourceCol) return 'column missing from source catalog';
    if (!modelColsByKey.has(key)) return 'column no longer exists in model';
    if (!isClosedCatalogEnum(sourceCol)) return 'catalog column is not a closed enum';
    return 'model already publishes enum wires';
  };

  let enumOverridesActive = 0;
  for (const key of enumOverrideKeys) {
    if (requiredUnpublishedEnum.has(key)) {
      enumOverridesActive++;
    } else {
      const { table, column } = splitTableColumnKey(key);
      const reason = diagnoseEnumNotInRequired(key);
      staleEntries++;
      errors.push({
        code: 'STALE_ENUM_OVERRIDE',
        table,
        column,
        key,
        reason,
        message: `Stale enum_override "${key}": ${reason}`,
      });
    }
  }

  let enumDebtActive = 0;
  for (const key of enumDebtKeys) {
    if (enumOverrideKeys.has(key) || !requiredUnpublishedEnum.has(key)) {
      const { table, column } = splitTableColumnKey(key);
      const reason = enumOverrideKeys.has(key)
        ? 'already covered by enum_overrides'
        : diagnoseEnumNotInRequired(key);
      staleEntries++;
      errors.push({
        code: 'STALE_ENUM_DEBT',
        table,
        column,
        key,
        reason,
        message: `Stale legacy_enum_debt "${key}": ${reason}`,
      });
    } else {
      enumDebtActive++;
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
      unpublishedCatalogEnums: errorsByCode.UNPUBLISHED_CATALOG_ENUM ?? 0,
      enumOverridesActive,
      enumDebtActive,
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

/**
 * Executes the embedded `ontology.knowledge` publication program in a Wasm
 * module's `telora.build.information` custom section, returning `null` when
 * the Wasm carries only data instructions without a publication `program`.
 */
export function extractKnowledgeFromWasm(wasmBytes) {
  const buildInfo = readBuildInfoFromWasm(wasmBytes);
  const publication = buildInfo?.entries?.['ontology.knowledge'];
  if (typeof publication?.program !== 'string' || !publication?.data) {
    return null;
  }
  const result = new Function('data', publication.program)(publication.data);
  return {
    graph: result?.graph ?? null,
    vocabulary: result?.vocabulary ?? [],
  };
}

export const GENERIC_CN_NOISE_NAMES = Object.freeze(
  new Set(['ID', '名称', '名字', '编码', '编号', '备注', '描述', '说明']),
);

export function normalizeCnText(text) {
  return String(text ?? '').replace(/\s+/g, '').toLowerCase();
}

export function isCheckableCnTerm(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (!/[\u4e00-\u9fff]/u.test(trimmed)) return false;
  return !GENERIC_CN_NOISE_NAMES.has(trimmed);
}

/**
 * Parses `{true: '...', false: '...'}` business labels from `description_cn`,
 * returning `{ trueLabel, falseLabel }` when both non-empty labels exist, or `null`.
 */
export function parseBooleanValueSemantics(descriptionCn) {
  if (typeof descriptionCn !== 'string') return null;
  for (const match of descriptionCn.matchAll(/\{([^}]*)\}/g)) {
    const body = match[1];
    const trueMatch = /(?:^|[\s,;，；])true\s*:\s*(?:'([^']*)'|"([^"]*)")/i.exec(body);
    const falseMatch = /(?:^|[\s,;，；])false\s*:\s*(?:'([^']*)'|"([^"]*)")/i.exec(body);
    if (!trueMatch || !falseMatch) continue;
    const trueLabel = (trueMatch[1] ?? trueMatch[2] ?? '').trim();
    const falseLabel = (falseMatch[1] ?? falseMatch[2] ?? '').trim();
    if (trueLabel.length > 0 && falseLabel.length > 0) {
      return { trueLabel, falseLabel };
    }
  }
  return null;
}

/**
 * Verifies that published measures, closed enum values, and boolean semantics
 * in the compiled knowledge graph carry Chinese labels/aliases matching `source_catalog.json`.
 */
export function checkKnowledgeChinese(knowledge, providerSig) {
  const graph = knowledge?.graph;
  const vocabulary = knowledge?.vocabulary ?? [];
  const vocabByKey = new Map(vocabulary.map((v) => [v.key, v]));

  const publishedMeasuresByCol = new Map();
  const publishedDimsByCol = new Map();
  const projectedDimsByCol = new Map();
  const publishedEnumDimsByCol = new Map();

  for (const df of graph?.facts ?? []) {
    if (typeof df?.key !== 'string' || !df.key.startsWith('datasets/')) continue;
    const ds = df.value ?? {};
    const dsId = decodeURIComponent(df.key.slice('datasets/'.length));
    const table = ds.source;
    if (!table) continue;

    const fieldToCol = new Map();
    for (const [name, field] of Object.entries(ds.fields ?? {})) {
      if (field?.column) {
        fieldToCol.set(name, field.column);
      }
    }

    for (const [mId, m] of Object.entries(ds.measures ?? {})) {
      if (['Count', 'CountDistinct'].includes(m?.aggregate)) continue;
      const fRef = m?.field || m?.anchor_field;
      const fName = fRef ? decodeURIComponent(fRef.split('#fields/')[1] || '') : '';
      const col = fieldToCol.get(fName);
      if (!col) continue;

      const vocab = vocabByKey.get(`${df.key}#measures/${encodeKnowledgeSegment(mId)}`);
      const texts = [vocab?.name, ...(vocab?.aliases ?? []), vocab?.doc].filter(Boolean);
      const colKey = `${table}.${col}`;
      if (!publishedMeasuresByCol.has(colKey)) {
        publishedMeasuresByCol.set(colKey, []);
      }
      publishedMeasuresByCol.get(colKey).push({
        dataset: dsId,
        id: mId,
        member: `${dsId}.${mId}`,
        texts,
      });
    }

    for (const [dId, d] of Object.entries(ds.dimensions ?? {})) {
      const fName = d?.field ? decodeURIComponent(d.field.split('#fields/')[1] || '') : '';
      const col = fieldToCol.get(fName);
      if (!col) continue;

      const colKey = `${table}.${col}`;
      const dVocab = vocabByKey.get(`${df.key}#dimensions/${encodeKnowledgeSegment(dId)}`);
      const dimTexts = [dVocab?.name, ...(dVocab?.aliases ?? []), dVocab?.doc].filter(Boolean);
      if (!publishedDimsByCol.has(colKey)) {
        publishedDimsByCol.set(colKey, []);
      }
      publishedDimsByCol.get(colKey).push({ dsId, dId, texts: dimTexts });
      if (d.projectable === true && ds.fields?.[fName]?.roles?.includes("Metric")) {
        if (!projectedDimsByCol.has(colKey)) projectedDimsByCol.set(colKey, []);
        projectedDimsByCol.get(colKey).push({ member: `${dsId}.${dId}`, texts: dimTexts });
      }


      if (!Array.isArray(d?.canonical_values) || d.canonical_values.length === 0) continue;

      const tyMatch = typeof d.type === 'string' ? d.type.match(/types\/[^)\s,]+/) : null;
      const tyKey = tyMatch ? tyMatch[0] : null;
      const wireToTexts = new Map();

      for (const cv of d.canonical_values) {
        const vVocab = tyKey
          ? vocabByKey.get(`${tyKey}#values/${encodeKnowledgeSegment(cv.id)}`)
          : null;
        const texts = [
          cv.id,
          cv.label,
          vVocab?.name,
          ...(vVocab?.aliases ?? []),
          vVocab?.doc,
        ].filter(Boolean);
        for (const w of cv.wires ?? []) {
          const wire = extractWireValue(w);
          if (!wireToTexts.has(wire)) {
            wireToTexts.set(wire, []);
          }
          wireToTexts.get(wire).push(...texts);
        }
      }

      if (!publishedEnumDimsByCol.has(colKey)) {
        publishedEnumDimsByCol.set(colKey, []);
      }
      publishedEnumDimsByCol.get(colKey).push({ dsId, dId, wireToTexts });
    }
  }

  const publishedMetricColumns = (key) => [
    ...(publishedMeasuresByCol.get(key) ?? []),
    ...(projectedDimsByCol.get(key) ?? []),
  ];

  let measureCnChecked = 0;
  let measureCnMatched = 0;
  let enumValueCnChecked = 0;
  let enumValueCnMatched = 0;
  let dimensionCnChecked = 0;
  let dimensionCnMatched = 0;
  let booleanSemanticsCnChecked = 0;
  let booleanSemanticsCnMatched = 0;
  const requiredCnGaps = new Map();

  const measureMappings = providerSig.termMappings?.measures ?? {};
  const enumValueMappings = providerSig.termMappings?.enumValues ?? {};
  const booleanSemanticsMappings = providerSig.termMappings?.booleanSemantics ?? {};
  const usedMeasureMappings = new Set();
  const usedEnumMappings = new Set();
  const usedBoolMappings = new Set();

  const errors = [];
  let termMappingsActive = 0;
  let staleTermMappings = 0;
  let unmatchedTermMappings = 0;

  const pushStaleTermMapping = ({ kind, key, wire = null, slot = null, reason }) => {
    const { table, column } = splitTableColumnKey(key);
    const qualified =
      wire !== null ? `${key} [${wire}]` : slot !== null ? `${key} (${slot})` : key;
    staleTermMappings++;
    errors.push({
      code: 'STALE_TERM_MAPPING',
      kind,
      table,
      column,
      key,
      ...(wire !== null ? { wire } : {}),
      ...(slot !== null ? { slot } : {}),
      reason,
      message: `Stale knowledge term mapping "${qualified}": ${reason}`,
    });
  };

  const evaluateTermWithMapping = ({
    kind,
    key,
    wire = null,
    slot = null,
    catalogCn,
    mappingEntry,
    markUsed,
    rawMatcher,
    mappedMatcher,
  }) => {
    const rawMatched = rawMatcher(catalogCn);
    if (!mappingEntry) {
      return { matched: rawMatched, errorKind: null };
    }
    markUsed();
    const { table, column } = splitTableColumnKey(key);
    const qualified =
      wire !== null ? `${key} [${wire}]` : slot !== null ? `${key} (${slot})` : key;

    if (
      typeof mappingEntry.catalog_cn !== 'string' ||
      normalizeCnText(mappingEntry.catalog_cn) !== normalizeCnText(catalogCn)
    ) {
      pushStaleTermMapping({
        kind,
        key,
        wire,
        slot,
        reason: `catalog_cn "${mappingEntry.catalog_cn ?? ''}" does not match source catalog "${catalogCn}"`,
      });
      return { matched: rawMatched, errorKind: 'stale' };
    }

    if (rawMatched) {
      pushStaleTermMapping({
        kind,
        key,
        wire,
        slot,
        reason: `knowledge already covers source catalog term "${catalogCn}"; rewrite mapping is redundant`,
      });
      return { matched: true, errorKind: 'stale' };
    }

    if (typeof mappingEntry.published_cn !== 'string' || !isCheckableCnTerm(mappingEntry.published_cn)) {
      unmatchedTermMappings++;
      errors.push({
        code: 'UNMATCHED_TERM_MAPPING',
        kind,
        table,
        column,
        key,
        ...(wire !== null ? { wire } : {}),
        ...(slot !== null ? { slot } : {}),
        catalogCn,
        publishedCn: mappingEntry.published_cn ?? null,
        message: `Unmatched knowledge term mapping "${qualified}": published_cn "${mappingEntry.published_cn ?? ''}" is missing or invalid`,
      });
      return { matched: false, errorKind: 'unmatched' };
    }

    if (mappedMatcher(mappingEntry.published_cn)) {
      termMappingsActive++;
      return { matched: true, errorKind: null };
    }

    unmatchedTermMappings++;
    errors.push({
      code: 'UNMATCHED_TERM_MAPPING',
      kind,
      table,
      column,
      key,
      ...(wire !== null ? { wire } : {}),
      ...(slot !== null ? { slot } : {}),
      catalogCn,
      publishedCn: mappingEntry.published_cn,
      message: `Unmatched knowledge term mapping "${qualified}": published term "${mappingEntry.published_cn}" (mapped from "${catalogCn}") not found in knowledge`,
    });
    return { matched: false, errorKind: 'unmatched' };
  };

  for (const [table, colMap] of providerSig.tables) {
    for (const [colName, sourceCol] of colMap) {
      const key = `${table}.${colName}`;

      if (sourceCol.columnType === 'measure' && isCheckableCnTerm(sourceCol.businessNameCn)) {
        const publishedMeasures = publishedMetricColumns(key);
        if (publishedMeasures.length > 0) {
          measureCnChecked++;
          const measureMatcher = (term) => {
            const target = normalizeCnText(term);
            return publishedMeasures.some((m) =>
              m.texts.some((t) => normalizeCnText(t).includes(target)),
            );
          };
          const mappingEntry = Object.hasOwn(measureMappings, key) ? measureMappings[key] : null;
          const res = evaluateTermWithMapping({
            kind: 'measure',
            key,
            catalogCn: sourceCol.businessNameCn,
            mappingEntry,
            markUsed: () => usedMeasureMappings.add(key),
            rawMatcher: measureMatcher,
            mappedMatcher: measureMatcher,
          });
          if (res.matched) {
            measureCnMatched++;
          } else if (res.errorKind !== 'unmatched') {
            requiredCnGaps.set(key, {
              kind: 'measure',
              table,
              column: colName,
              expectedCn: sourceCol.businessNameCn,
              members: publishedMeasures.map((m) => m.member),
            });
          }
        }
      }

      if (sourceCol.columnType === 'dimension' && isCheckableCnTerm(sourceCol.businessNameCn)) {
        const publishedDims = publishedDimsByCol.get(key) ?? [];
        if (publishedDims.length > 0) {
          dimensionCnChecked++;
          const target = normalizeCnText(sourceCol.businessNameCn);
          const matched = publishedDims.some((d) =>
            d.texts.some((t) => normalizeCnText(t).includes(target)),
          );
          if (matched) {
            dimensionCnMatched++;
          }
        }
      }

      if (sourceCol.scalar === 'Bool') {
        const sem = parseBooleanValueSemantics(sourceCol.descriptionCn);
        const publishedDims = publishedDimsByCol.get(key) ?? [];
        if (sem !== null && publishedDims.length > 0) {
          booleanSemanticsCnChecked++;
          const publishedEnumDims = publishedEnumDimsByCol.get(key) ?? [];
          const hasEnumDims = publishedEnumDims.length > 0;
          const combinedDimTexts = publishedDims.flatMap((d) => d.texts);
          const enumTrueTexts = hasEnumDims
            ? publishedEnumDims.flatMap((d) => d.wireToTexts.get('true') ?? [])
            : [];
          const enumFalseTexts = hasEnumDims
            ? publishedEnumDims.flatMap((d) => d.wireToTexts.get('false') ?? [])
            : [];

          const slots = [
            ...(isCheckableCnTerm(sourceCol.businessNameCn)
              ? [
                  {
                    slot: 'dimension',
                    catalogCn: sourceCol.businessNameCn.trim(),
                    texts: combinedDimTexts,
                  },
                ]
              : []),
            {
              slot: 'true',
              catalogCn: sem.trueLabel,
              texts: hasEnumDims ? enumTrueTexts : combinedDimTexts,
            },
            {
              slot: 'false',
              catalogCn: sem.falseLabel,
              texts: hasEnumDims ? enumFalseTexts : combinedDimTexts,
            },
          ];

          const colBoolMappings = Object.hasOwn(booleanSemanticsMappings, key)
            ? booleanSemanticsMappings[key]
            : null;
          const missingTerms = [];
          const seenMissing = new Set();
          let hasUnmatchedMapping = false;

          for (const item of slots) {
            const boolMatcher = (term) => {
              const target = normalizeCnText(term);
              return item.texts.some((t) => normalizeCnText(t).includes(target));
            };
            const mappingEntry =
              colBoolMappings && Object.hasOwn(colBoolMappings, item.slot)
                ? colBoolMappings[item.slot]
                : null;
            const res = evaluateTermWithMapping({
              kind: 'boolean_semantics',
              key,
              slot: item.slot,
              catalogCn: item.catalogCn,
              mappingEntry,
              markUsed: () => usedBoolMappings.add(`${key}\0${item.slot}`),
              rawMatcher: boolMatcher,
              mappedMatcher: boolMatcher,
            });
            if (!res.matched) {
              if (res.errorKind === 'unmatched') {
                hasUnmatchedMapping = true;
              } else {
                const nt = normalizeCnText(item.catalogCn);
                if (!seenMissing.has(nt)) {
                  seenMissing.add(nt);
                  missingTerms.push(item.catalogCn);
                }
              }
            }
          }

          if (missingTerms.length === 0 && !hasUnmatchedMapping) {
            booleanSemanticsCnMatched++;
          } else if (missingTerms.length > 0 && !requiredCnGaps.has(key)) {
            requiredCnGaps.set(key, {
              kind: 'boolean_semantics',
              table,
              column: colName,
              missingTerms,
              expectedSemantics: sem,
              dimensions: publishedDims.map((d) => `${d.dsId}.${d.dId}`),
            });
          }
        }
      }

      if (isClosedCatalogEnum(sourceCol)) {
        const publishedEnumDims = publishedEnumDimsByCol.get(key) ?? [];
        if (publishedEnumDims.length > 0) {
          const seenPairs = new Set();
          const missingValues = [];
          const colEnumMappings = Object.hasOwn(enumValueMappings, key)
            ? enumValueMappings[key]
            : null;
          for (const entry of sourceCol.enumEntries ?? []) {
            if (!isCheckableCnTerm(entry.valueDescCn)) continue;
            const expectedCn = entry.valueDescCn.trim();
            const pairKey = `${entry.value}\0${expectedCn}`;
            if (seenPairs.has(pairKey)) continue;
            seenPairs.add(pairKey);

            enumValueCnChecked++;
            const wireTexts = publishedEnumDims.flatMap(
              (dim) => dim.wireToTexts.get(entry.value) ?? [],
            );
            const enumMatcher = (term) => {
              const target = normalizeCnText(term);
              return wireTexts.some(
                (t) => /[\u4e00-\u9fff]/u.test(t) && normalizeCnText(t).includes(target),
              );
            };
            const mappingEntry =
              colEnumMappings && Object.hasOwn(colEnumMappings, entry.value)
                ? colEnumMappings[entry.value]
                : null;
            const res = evaluateTermWithMapping({
              kind: 'enum_value',
              key,
              wire: entry.value,
              catalogCn: expectedCn,
              mappingEntry,
              markUsed: () => usedEnumMappings.add(`${key}\0${entry.value}`),
              rawMatcher: enumMatcher,
              mappedMatcher: enumMatcher,
            });
            if (res.matched) {
              enumValueCnMatched++;
            } else if (res.errorKind !== 'unmatched') {
              missingValues.push({ wire: entry.value, expectedCn });
            }
          }
          if (missingValues.length > 0 && !requiredCnGaps.has(key)) {
            requiredCnGaps.set(key, {
              kind: 'enum_value',
              table,
              column: colName,
              missingValues,
              dimensions: publishedEnumDims.map((d) => `${d.dsId}.${d.dId}`),
            });
          }
        }
      }
    }
  }

  for (const key of Object.keys(measureMappings)) {
    if (usedMeasureMappings.has(key)) continue;
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    const reason = !sourceCol
      ? 'column missing from source catalog'
      : sourceCol.columnType !== 'measure' || !isCheckableCnTerm(sourceCol.businessNameCn)
        ? 'column has no checkable Chinese measure in source catalog'
        : 'measure is not published in knowledge';
    pushStaleTermMapping({ kind: 'measure', key, reason });
  }

  for (const [key, wireMap] of Object.entries(enumValueMappings)) {
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    const publishedDims = publishedEnumDimsByCol.get(key) ?? [];
    for (const wire of Object.keys(wireMap ?? {})) {
      if (usedEnumMappings.has(`${key}\0${wire}`)) continue;
      const entry = sourceCol?.enumEntries?.find((e) => e.value === wire);
      const reason = !sourceCol
        ? 'column missing from source catalog'
        : !isClosedCatalogEnum(sourceCol) || publishedDims.length === 0
          ? 'column has no checkable closed enum dimension in knowledge'
          : !entry || !isCheckableCnTerm(entry.valueDescCn)
            ? `enum wire "${wire}" missing or has no checkable Chinese label in source catalog`
            : 'enum mapping is unused';
      pushStaleTermMapping({ kind: 'enum_value', key, wire, reason });
    }
  }

  for (const [key, slotMap] of Object.entries(booleanSemanticsMappings)) {
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    const sem = sourceCol?.scalar === 'Bool' ? parseBooleanValueSemantics(sourceCol.descriptionCn) : null;
    const publishedDims = publishedDimsByCol.get(key) ?? [];
    for (const slot of Object.keys(slotMap ?? {})) {
      if (usedBoolMappings.has(`${key}\0${slot}`)) continue;
      const reason = !sourceCol
        ? 'column missing from source catalog'
        : sourceCol.scalar !== 'Bool' || sem === null || publishedDims.length === 0
          ? 'column has no checkable boolean semantics in knowledge'
          : !['dimension', 'true', 'false'].includes(slot)
            ? `unknown boolean semantics slot "${slot}"`
            : 'boolean semantics slot is not checkable in source catalog';
      pushStaleTermMapping({ kind: 'boolean_semantics', key, slot, reason });
    }
  }

  const knowledgeCnOverrides = providerSig.knowledgeCnOverrides ?? {};
  const legacyKnowledgeCnDebt = providerSig.legacyKnowledgeCnDebt ?? {};
  const knowledgeCnOverrideKeys = new Set(Object.keys(knowledgeCnOverrides));
  const knowledgeCnDebtKeys = new Set(Object.keys(legacyKnowledgeCnDebt));

  const isValidKnowledgeCnEntry = (entry, gap) => entry?.kind == null || entry.kind === gap.kind;

  const isCoveredByKnowledgeCnLedger = (key, gap) => {
    if (knowledgeCnOverrideKeys.has(key)) {
      return isValidKnowledgeCnEntry(knowledgeCnOverrides[key], gap);
    }
    if (knowledgeCnDebtKeys.has(key)) {
      return isValidKnowledgeCnEntry(legacyKnowledgeCnDebt[key], gap);
    }
    return false;
  };

  for (const [key, gap] of requiredCnGaps) {
    if (isCoveredByKnowledgeCnLedger(key, gap)) continue;
    if (gap.kind === 'measure') {
      errors.push({
        code: 'MISSING_CN_IN_KNOWLEDGE',
        kind: 'measure',
        table: gap.table,
        column: gap.column,
        expectedCn: gap.expectedCn,
        members: gap.members,
        message: `Missing Chinese alias in knowledge for measure "${key}": expected "${gap.expectedCn}" on [${gap.members.join(', ')}]`,
      });
    } else if (gap.kind === 'enum_value') {
      errors.push({
        code: 'MISSING_CN_IN_KNOWLEDGE',
        kind: 'enum_value',
        table: gap.table,
        column: gap.column,
        missingValues: gap.missingValues,
        dimensions: gap.dimensions,
        message: `Missing Chinese enum value alias in knowledge for "${key}": ${gap.missingValues.map((v) => `${v.wire}=>${v.expectedCn}`).join(', ')}`,
      });
    } else {
      errors.push({
        code: 'MISSING_CN_IN_KNOWLEDGE',
        kind: 'boolean_semantics',
        table: gap.table,
        column: gap.column,
        missingTerms: gap.missingTerms,
        expectedSemantics: gap.expectedSemantics,
        dimensions: gap.dimensions,
        message: `Missing Chinese boolean semantics in knowledge for "${key}": missing [${gap.missingTerms.join(', ')}] on [${gap.dimensions.join(', ')}]`,
      });
    }
  }

  const diagnoseKnowledgeCnNotInRequired = (key, entry) => {
    if (requiredCnGaps.has(key)) {
      const gap = requiredCnGaps.get(key);
      if (entry?.kind != null && entry.kind !== gap.kind) {
        return `entry kind "${entry.kind}" does not match actual "${gap.kind}"`;
      }
    }
    const { table, column } = splitTableColumnKey(key);
    const sourceCol = column ? providerSig.tables.get(table)?.get(column) : undefined;
    if (!sourceCol) return 'column missing from source catalog';
    const hasMeasure =
      sourceCol.columnType === 'measure' &&
      isCheckableCnTerm(sourceCol.businessNameCn) &&
      publishedMetricColumns(key).length > 0;
    const hasEnum =
      isClosedCatalogEnum(sourceCol) && (publishedEnumDimsByCol.get(key)?.length ?? 0) > 0;
    const hasBooleanSemantics =
      sourceCol.scalar === 'Bool' &&
      parseBooleanValueSemantics(sourceCol.descriptionCn) !== null &&
      (publishedDimsByCol.get(key)?.length ?? 0) > 0;
    if (!hasMeasure && !hasEnum && !hasBooleanSemantics) {
      return 'column has no checkable Chinese measure or enum dimension in knowledge';
    }
    return 'knowledge already covers source Chinese labels';
  };

  let staleEntries = 0;
  let knowledgeCnOverridesActive = 0;
  for (const key of knowledgeCnOverrideKeys) {
    const entry = knowledgeCnOverrides[key];
    if (requiredCnGaps.has(key) && isValidKnowledgeCnEntry(entry, requiredCnGaps.get(key))) {
      knowledgeCnOverridesActive++;
    } else {
      const { table, column } = splitTableColumnKey(key);
      const reason = diagnoseKnowledgeCnNotInRequired(key, entry);
      staleEntries++;
      errors.push({
        code: 'STALE_KNOWLEDGE_CN_OVERRIDE',
        table,
        column,
        key,
        reason,
        message: `Stale knowledge_cn_override "${key}": ${reason}`,
      });
    }
  }

  let knowledgeCnDebtActive = 0;
  for (const key of knowledgeCnDebtKeys) {
    const entry = legacyKnowledgeCnDebt[key];
    if (knowledgeCnOverrideKeys.has(key)) {
      const { table, column } = splitTableColumnKey(key);
      staleEntries++;
      errors.push({
        code: 'STALE_KNOWLEDGE_CN_DEBT',
        table,
        column,
        key,
        reason: 'already covered by knowledge_cn_overrides',
        message: `Stale legacy_knowledge_cn_debt "${key}": already covered by knowledge_cn_overrides`,
      });
    } else if (requiredCnGaps.has(key) && isValidKnowledgeCnEntry(entry, requiredCnGaps.get(key))) {
      knowledgeCnDebtActive++;
    } else {
      const { table, column } = splitTableColumnKey(key);
      const reason = diagnoseKnowledgeCnNotInRequired(key, entry);
      staleEntries++;
      errors.push({
        code: 'STALE_KNOWLEDGE_CN_DEBT',
        table,
        column,
        key,
        reason,
        message: `Stale legacy_knowledge_cn_debt "${key}": ${reason}`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    summary: {
      knowledgeChecked: true,
      measureCnChecked,
      measureCnMatched,
      enumValueCnChecked,
      enumValueCnMatched,
      dimensionCnChecked,
      dimensionCnMatched,
      booleanSemanticsCnChecked,
      booleanSemanticsCnMatched,
      missingCnInKnowledge: errors.filter((e) => e.code === 'MISSING_CN_IN_KNOWLEDGE').length,
      knowledgeCnOverridesActive,
      knowledgeCnDebtActive,
      termMappingsActive,
      unmatchedTermMappings,
      staleTermMappings,
      staleEntries: staleEntries + staleTermMappings,
    },
    errors,
    warnings: [],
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
