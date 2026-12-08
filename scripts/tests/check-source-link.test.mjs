import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  GENERIC_CN_NOISE_NAMES,
  MAX_CLOSED_ENUM_VALUES,
  SOURCE_UNIT_MAP,
  checkImportAgainstContract,
  checkKnowledgeChinese,
  checkSourceLink,
  extractImportSignatureFromContract,
  extractImportSignatureFromWasm,
  extractKnowledgeFromWasm,
  extractProviderSignatureFromCatalog,
  isCheckableCnTerm,
  isClosedCatalogEnum,
  mapSourceScalar,
  mapSourceUnit,
  normalizeCnText,
  normalizeScalar,
  normalizeUnit,
  parseBooleanValueSemantics,
  verifySqliteAgainstSignature,
} from '../lib/source-link.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function encodeLeb128(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function buildTestWasm(buildInformationJson) {
  const magicAndVersion = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const sectionName = Buffer.from('telora.build.information', 'utf8');
  const payloadJson = Buffer.from(JSON.stringify(buildInformationJson), 'utf8');
  const sectionBody = Buffer.concat([encodeLeb128(sectionName.length), sectionName, payloadJson]);
  const customSection = Buffer.concat([
    Buffer.from([0x00]),
    encodeLeb128(sectionBody.length),
    sectionBody,
  ]);
  return Buffer.concat([magicAndVersion, customSection]);
}

function makeBaseImportSig() {
  return {
    datasets: [
      {
        id: 'device',
        table: 'T_DEVICE',
        grain: ['id'],
        fields: [
          { name: 'device_id', column: 'id', scalar: 'String', nullable: false },
          { name: 'status', column: 'oper_status', scalar: 'Int', nullable: false },
          { name: 'enabled', column: 'is_enabled', scalar: 'Bool', nullable: false },
          { name: 'parent_id', column: 'parent_id', scalar: 'String', nullable: true },
        ],
        roles: [],
      },
      {
        id: 'site',
        table: 'T_SITE',
        grain: ['site_id'],
        fields: [
          { name: 'site_id', column: 'SITE_ID', scalar: 'String', nullable: false },
        ],
        roles: [],
      },
    ],
    dimensions: [
      {
        dataset: 'device',
        id: 'status_dim',
        column: 'oper_status',
        halfOpen: false,
        wires: ['1', '2'],
      },
    ],
    relations: [
      {
        id: 'device_in_site',
        fromDataset: 'device',
        toDataset: 'site',
        fromCardinality: 'Many0',
        toCardinality: 'Optional',
        fromColumns: ['parent_id'],
        toColumns: ['SITE_ID'],
      },
    ],
  };
}

function makeBaseProviderSig() {
  return extractProviderSignatureFromCatalog(
    {
      datasets: [
        {
          table: 'T_DEVICE',
          fields: [
            { name: 'id', type: { type: 'uuid' }, nullable: 'N', isPK: 'Y', properties: {} },
            {
              name: 'oper_status',
              type: { type: 'integer' },
              nullable: 'N',
              isPK: 'N',
              properties: {
                'dte.enum.values': JSON.stringify([
                  { value: 1, valueDesc: 'up' },
                  { value: 2, valueDesc: 'down' },
                ]),
              },
            },
            { name: 'is_enabled', type: { type: 'boolean' }, nullable: 'N', isPK: 'N', properties: {} },
            { name: 'parent_id', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
          ],
        },
        {
          table: 'T_SITE',
          fields: [
            { name: 'SITE_ID', type: { type: 'string' }, nullable: 'N', isPK: 'Y', properties: {} },
          ],
        },
      ],
    },
    {},
  );
}

test('normalizeScalar and mapSourceScalar handle all supported types and reject unknown types', () => {
  assert.equal(normalizeScalar('std::prelude::Bool'), 'Bool');
  assert.equal(normalizeScalar('std/prelude::Bool'), 'Bool');
  assert.equal(normalizeScalar('custom::Bool'), 'Bool');
  assert.equal(normalizeScalar('shape:2fae1baf16bbcd1f32f616100e313d697a3183ef54b76f74fd1c7719f2a5da0b'), 'Bool');
  assert.equal(normalizeScalar('std::prelude::Int'), 'Int');
  assert.equal(normalizeScalar('std::prelude::Float'), 'Float');
  assert.equal(normalizeScalar('std::prelude::String'), 'String');
  assert.equal(normalizeScalar('Bool'), 'Bool');
  assert.equal(normalizeScalar('Int'), 'Int');
  assert.equal(normalizeScalar('Float'), 'Float');
  assert.equal(normalizeScalar('String'), 'String');

  assert.equal(mapSourceScalar('boolean'), 'Bool');
  assert.equal(mapSourceScalar('integer'), 'Int');
  assert.equal(mapSourceScalar('long'), 'Int');
  assert.equal(mapSourceScalar('float'), 'Float');
  assert.equal(mapSourceScalar('double'), 'Float');
  assert.equal(mapSourceScalar('string'), 'String');
  assert.equal(mapSourceScalar('uuid'), 'String');
  assert.equal(mapSourceScalar('datetime'), 'String');
  assert.equal(mapSourceScalar('enum'), 'String');

  assert.throws(() => mapSourceScalar('decimal'), /Unknown source scalar type: decimal/);
  assert.throws(() => mapSourceScalar(undefined), /Unknown source scalar type/);
});

test('SOURCE_UNIT_MAP, mapSourceUnit, and normalizeUnit cover all 16 source units and reject invalid inputs', () => {
  assert.equal(Object.isFrozen(SOURCE_UNIT_MAP), true);
  assert.equal(Object.keys(SOURCE_UNIT_MAP).length, 16);

  const expectedUnits = [
    ['bits_per_second', 'bit_rate', { symbol: 'bit/s', quantity: 'bit_rate', scale: 1 }],
    ['bytes_per_second', 'byte_rate', { symbol: 'byte/s', quantity: 'data_rate', scale: 1 }],
    ['byte', 'data_size', { symbol: 'byte', quantity: 'data_size', scale: 1 }],
    ['day', 'time', { symbol: 'day', quantity: 'time', scale: 86400 }],
    ['decibel_milliwatt', 'power_level', { symbol: 'dBm', quantity: 'power_level', scale: 1 }],
    ['degree_celsius', 'thermodynamic_temperature', { symbol: '°C', quantity: 'thermodynamic_temperature', scale: 1 }],
    ['gigabits_per_second', 'bit_rate', { symbol: 'Gbit/s', quantity: 'bit_rate', scale: 1000000000 }],
    ['hertz', 'frequency', { symbol: 'Hz', quantity: 'frequency', scale: 1 }],
    ['kilobits_per_second', 'bit_rate', { symbol: 'kbit/s', quantity: 'bit_rate', scale: 1000 }],
    ['kilobyte', 'data_size', { symbol: 'KB', quantity: 'data_size', scale: 1000 }],
    ['megabits_per_second', 'bit_rate', { symbol: 'Mbit/s', quantity: 'bit_rate', scale: 1000000 }],
    ['megabyte', 'data_size', { symbol: 'MB', quantity: 'data_size', scale: 1000000 }],
    ['millisecond', 'time', { symbol: 'ms', quantity: 'time', scale: 0.001 }],
    ['one', 'ratio', { symbol: '1', quantity: 'ratio', scale: 1 }],
    ['percent', 'ratio', { symbol: '%', quantity: 'ratio', scale: 0.01 }],
    ['watt', 'power', { symbol: 'W', quantity: 'power', scale: 1 }],
  ];
  for (const [unitName, unitType, expected] of expectedUnits) {
    const mapped = mapSourceUnit(unitName, unitType);
    assert.deepEqual(mapped, expected);
    // Ensure mapSourceUnit returns a fresh copy rather than the frozen map entry.
    mapped.scale = 999;
    assert.equal(mapSourceUnit(unitName, unitType).scale, expected.scale);
  }

  assert.equal(mapSourceUnit(null, null), null);
  assert.equal(mapSourceUnit(undefined, undefined), null);
  assert.equal(mapSourceUnit('', ''), null);

  assert.throws(() => mapSourceUnit('megabyte', null), /Unknown source unit/);
  assert.throws(() => mapSourceUnit(null, 'data_size'), /Unknown source unit/);
  assert.throws(() => mapSourceUnit('terabyte', 'data_size'), /Unknown source unit/);

  assert.equal(normalizeUnit(null), null);
  assert.equal(normalizeUnit(undefined), null);
  assert.deepEqual(normalizeUnit({ symbol: 'MB', quantity: 'data_size', scale: 1000000 }), {
    symbol: 'MB',
    quantity: 'data_size',
    scale: 1000000,
  });

  assert.throws(() => normalizeUnit('MB'), /Expected unit object or null/);
  assert.throws(() => normalizeUnit({ symbol: '', quantity: 'data_size', scale: 1 }), /Invalid unit symbol/);
  assert.throws(() => normalizeUnit({ symbol: 'MB', quantity: ' ', scale: 1 }), /Invalid unit quantity/);
  assert.throws(() => normalizeUnit({ symbol: 'MB', quantity: 'data_size', scale: 0 }), /Invalid unit scale/);
  assert.throws(() => normalizeUnit({ symbol: 'MB', quantity: 'data_size', scale: -1 }), /Invalid unit scale/);
  assert.throws(() => normalizeUnit({ symbol: 'MB', quantity: 'data_size', scale: Number.NaN }), /Invalid unit scale/);
  assert.throws(() => normalizeUnit({ symbol: 'MB', quantity: 'data_size', scale: Number.POSITIVE_INFINITY }), /Invalid unit scale/);
  assert.throws(() => normalizeUnit({ symbol: 'MB', quantity: 'data_size', scale: '1000' }), /Invalid unit scale/);
});

test('extractImportSignatureFromWasm parses custom section, normalizes scalars, maps relation keys, and detects contract drift', () => {
  const buildInfo = {
    entries: {
      'ontology.knowledge': {
        data: {
          instructions: [
            [
              'dataset',
              {
                id: 'device',
                source: 'T_DEVICE',
                grain: ['device_id'],
                clock: null,
                roles: ['Entity'],
                fields: [
                  { name: 'device_id', column: 'id', storage_type: 'std::prelude::String', nullable: false },
                  { name: 'is_active', column: 'active', storage_type: 'shape:2fae1baf16bbcd1f32f616100e313d697a3183ef54b76f74fd1c7719f2a5da0b', nullable: false },
                  { name: 'site_ref', column: 'siteId', storage_type: 'std/prelude::String', nullable: true },
                  {
                    name: 'status',
                    column: 'operStatus',
                    storage_type: 'std::prelude::Int',
                    nullable: false,
                    unit: { symbol: 'ms', quantity: 'time', scale: 0.001 },
                  },
                ],
              },
            ],
            [
              'dataset',
              {
                id: 'site',
                source: 'T_SITE',
                grain: ['site_key'],
                clock: null,
                roles: [],
                fields: [
                  { name: 'site_key', column: 'SITE_ID', storage_type: 'String', nullable: false },
                  { name: 'tenant_key', column: 'TENANT_ID', storage_type: 'String', nullable: false },
                ],
              },
            ],
            [
              'capabilities',
              {
                dimensions: [
                  {
                    dataset: 'device',
                    id: 'device_status',
                    field: 'status',
                    half_open: false,
                    canonical_values: [
                      { id: 'Up', wires: [{ Integer: 1 }] },
                      { id: 'Down', wires: [{ Integer: 2 }, { Integer: 3 }] },
                    ],
                  },
                ],
                relations: [
                  {
                    id: 'device_to_site',
                    from_dataset: 'device',
                    to_dataset: 'site',
                    cardinality: { from: 'Many0', to: 'Optional' },
                    key: {
                      op: 'prefer',
                      inputs: [
                        {
                          op: 'and',
                          inputs: [
                            { op: 'eq', from: 'site_ref', to: 'site_key' },
                            { op: 'eq', from: 'device_id', to: 'tenant_key' },
                          ],
                        },
                        {
                          op: 'or',
                          inputs: [{ op: 'eq', from: 'site_ref', to: 'site_key' }],
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          ],
        },
      },
    },
  };

  const wasmBytes = buildTestWasm(buildInfo);
  const wasmSig = extractImportSignatureFromWasm(wasmBytes);

  assert.equal(wasmSig.datasets.length, 2);
  assert.equal(wasmSig.datasets[0].fields[1].scalar, 'Bool');
  assert.equal(wasmSig.datasets[0].fields[2].scalar, 'String');
  assert.equal(wasmSig.datasets[0].fields[2].unit, null);
  assert.deepEqual(wasmSig.datasets[0].fields[3].unit, { symbol: 'ms', quantity: 'time', scale: 0.001 });
  assert.deepEqual(wasmSig.dimensions, [
    {
      dataset: 'device',
      id: 'device_status',
      column: 'operStatus',
      halfOpen: false,
      wires: ['1', '2', '3'],
    },
  ]);
  assert.deepEqual(wasmSig.relations, [
    {
      id: 'device_to_site',
      fromDataset: 'device',
      toDataset: 'site',
      fromCardinality: 'Many0',
      toCardinality: 'Optional',
      fromColumns: ['siteId', 'id', 'siteId'],
      toColumns: ['SITE_ID', 'TENANT_ID', 'SITE_ID'],
    },
  ]);

  const matchingContract = extractImportSignatureFromContract({
    model: {
      datasets: [
        {
          id: 'device',
          table: 'T_DEVICE',
          grain: ['device_id'],
          fields: [
            { name: 'device_id', column: 'id', scalar: 'String', nullable: false },
            { name: 'is_active', column: 'active', scalar: 'Bool', nullable: false },
            { name: 'site_ref', column: 'siteId', scalar: 'String', nullable: true },
            {
              name: 'status',
              column: 'operStatus',
              scalar: 'Int',
              nullable: false,
              unit: { symbol: 'ms', quantity: 'time', scale: 0.001 },
            },
          ],
        },
        {
          id: 'site',
          table: 'T_SITE',
          grain: ['site_key'],
          fields: [
            { name: 'site_key', column: 'SITE_ID', scalar: 'String', nullable: false },
            { name: 'tenant_key', column: 'TENANT_ID', scalar: 'String', nullable: false },
          ],
        },
      ],
      dimensions: [],
      relations: [],
    },
  });
  assert.deepEqual(checkImportAgainstContract(wasmSig, matchingContract), []);

  const driftedContract = structuredClone(matchingContract);
  driftedContract.datasets[0].fields[1].scalar = 'String';
  driftedContract.datasets[0].fields[2].nullable = false;
  driftedContract.datasets[0].fields[3].unit = { symbol: 'day', quantity: 'time', scale: 86400 };
  driftedContract.datasets[1].table = 'T_SITE_ALT';
  const drift = checkImportAgainstContract(wasmSig, driftedContract);
  assert.equal(drift.length, 4);
  assert.ok(drift.every((d) => d.code === 'WASM_CONTRACT_DRIFT'));
  const unitDrift = drift.find((d) => d.column === 'operStatus');
  assert.deepEqual(unitDrift.wasmUnit, { symbol: 'ms', quantity: 'time', scale: 0.001 });
  assert.deepEqual(unitDrift.contractUnit, { symbol: 'day', quantity: 'time', scale: 86400 });
  assert.match(unitDrift.message, /unit differs/);
});

test('checkSourceLink passes on valid aligned signature and reports all 6 rule violations on mismatches', () => {
  const passResult = checkSourceLink(makeBaseImportSig(), makeBaseProviderSig());
  assert.equal(passResult.ok, true);
  assert.equal(passResult.errors.length, 0);
  assert.equal(passResult.warnings.length, 0);
  assert.equal(passResult.summary.enumColumnsTotal, 1);
  assert.equal(passResult.summary.enumColumnsWithValues, 1);
  assert.equal(passResult.summary.enumColumnsMatched, 1);

  const importSig = {
    datasets: [
      {
        id: 'ds_main',
        table: 'T_MAIN',
        grain: ['id'],
        fields: [
          { name: 'id', column: 'id', scalar: 'String', nullable: false },
          { name: 'missing_col', column: 'ghost_col', scalar: 'String', nullable: true },
          { name: 'bad_scalar', column: 'count_col', scalar: 'String', nullable: false },
          { name: 'narrowed', column: 'nullable_src', scalar: 'String', nullable: false },
          { name: 'widened', column: 'nonnull_src', scalar: 'String', nullable: true },
          { name: 'overridden_ok', column: 'override_src', scalar: 'String', nullable: false },
          { name: 'debt_ok', column: 'debt_src', scalar: 'String', nullable: false },
          { name: 'enum_col', column: 'enum_col', scalar: 'String', nullable: false },
          { name: 'fk_nullable', column: 'fk_col', scalar: 'String', nullable: true },
        ],
        roles: [],
      },
      {
        id: 'ds_shared_mirror',
        table: 'T_MAIN',
        grain: ['id'],
        fields: [
          { name: 'narrowed', column: 'nullable_src', scalar: 'String', nullable: false },
        ],
        roles: [],
      },
      {
        id: 'ds_missing_tbl',
        table: 'T_NO_SUCH_TABLE',
        grain: ['id'],
        fields: [{ name: 'id', column: 'id', scalar: 'String', nullable: false }],
        roles: [],
      },
      {
        id: 'ds_target',
        table: 'T_TARGET',
        grain: ['id'],
        fields: [{ name: 'id', column: 'id', scalar: 'String', nullable: false }],
        roles: [],
      },
    ],
    dimensions: [
      {
        dataset: 'ds_main',
        id: 'enum_dim',
        column: 'enum_col',
        halfOpen: false,
        wires: ['A'],
      },
    ],
    relations: [
      {
        id: 'bad_fk_rel',
        fromDataset: 'ds_main',
        toDataset: 'ds_target',
        fromCardinality: 'Many0',
        toCardinality: 'One',
        fromColumns: ['fk_col'],
        toColumns: ['id'],
      },
    ],
  };

  const providerSig = extractProviderSignatureFromCatalog(
    {
      datasets: [
        {
          table: 'T_MAIN',
          fields: [
            { name: 'id', type: { type: 'string' }, nullable: 'N', isPK: 'Y', properties: {} },
            { name: 'count_col', type: { type: 'integer' }, nullable: 'N', isPK: 'N', properties: {} },
            { name: 'nullable_src', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'nonnull_src', type: { type: 'string' }, nullable: 'N', isPK: 'N', properties: {} },
            { name: 'override_src', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'debt_src', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
            {
              name: 'enum_col',
              type: { type: 'enum', symbols: ['A', 'B'] },
              nullable: 'N',
              isPK: 'N',
              properties: {},
            },
            { name: 'fk_col', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
          ],
        },
        {
          table: 'T_TARGET',
          fields: [{ name: 'id', type: { type: 'string' }, nullable: 'N', isPK: 'Y', properties: {} }],
        },
        {
          table: 'T_UNMODELED',
          fields: [{ name: 'id', type: { type: 'string' }, nullable: 'N', isPK: 'Y', properties: {} }],
        },
      ],
    },
    {
      non_null_overrides: {
        'T_MAIN.override_src': { reason: 'valid active override' },
        'T_MAIN.nonnull_src': { reason: 'stale: source already non-null' },
        'T_MAIN.fk_col': { reason: 'stale: model marks nullable' },
        'T_MAIN.deleted_col': { reason: 'stale: missing from catalog' },
      },
      excluded_tables: {
        T_TARGET: { reason: 'stale: actually modeled' },
        T_GONE: { reason: 'stale: missing from catalog' },
      },
      legacy_non_null_debt: {
        'T_MAIN.debt_src': { reason: 'valid legacy debt' },
        'T_MAIN.override_src': { reason: 'stale: already in non_null_overrides' },
        'T_MAIN.nonnull_src': { reason: 'stale: source already non-null' },
        'T_MAIN.fk_col': { reason: 'stale: model marks nullable' },
      },
    },
  );

  const failResult = checkSourceLink(importSig, providerSig);
  assert.equal(failResult.ok, false);

  const byCode = failResult.summary.errorsByCode;
  assert.equal(byCode.MISSING_SOURCE_TABLE, 1);
  assert.equal(byCode.UNMODELED_SOURCE_TABLE, 1);
  assert.equal(byCode.MISSING_SOURCE_COLUMN, 1);
  assert.equal(byCode.SCALAR_TYPE_MISMATCH, 1);
  // Deduplicated across ds_main and ds_shared_mirror: only 1 error for T_MAIN.nullable_src
  assert.equal(byCode.NULLABILITY_NARROWING, 1);
  assert.equal(byCode.STALE_OVERRIDE, 3);
  assert.equal(byCode.STALE_EXCLUDED_TABLE, 2);
  assert.equal(byCode.STALE_DEBT, 3);
  assert.equal(byCode.MISSING_ENUM_WIRE, 1);
  assert.equal(byCode.NULLABLE_FK_WITH_ONE_CARDINALITY, 1);

  assert.equal(failResult.summary.nonNullOverridesActive, 1);
  assert.equal(failResult.summary.staleEntries, 8);
  assert.equal(failResult.warnings.length, 1);
  assert.equal(failResult.warnings[0].code, 'NULLABILITY_WIDENING');
});

test('checkSourceLink partitions O ∪ R into mutually exclusive and exhaustive R \\ O, R ∩ O, and O \\ R buckets', () => {
  const importSig = {
    datasets: [
      {
        id: 'ds_part',
        table: 'T_PART',
        grain: ['id'],
        fields: [
          { name: 'id', column: 'id', scalar: 'String', nullable: false },
          { name: 'r_only', column: 'r_only', scalar: 'String', nullable: false },
          { name: 'r_and_o', column: 'r_and_o', scalar: 'String', nullable: false },
          { name: 'o_nonnull_src', column: 'o_nonnull_src', scalar: 'String', nullable: false },
          { name: 'o_nullable_model', column: 'o_nullable_model', scalar: 'String', nullable: true },
        ],
        roles: [],
      },
    ],
    dimensions: [],
    relations: [],
  };

  const providerSig = extractProviderSignatureFromCatalog(
    {
      datasets: [
        {
          table: 'T_PART',
          fields: [
            { name: 'id', type: { type: 'string' }, nullable: 'N', isPK: 'Y', properties: {} },
            { name: 'r_only', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'r_and_o', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'o_nonnull_src', type: { type: 'string' }, nullable: 'N', isPK: 'N', properties: {} },
            { name: 'o_nullable_model', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'o_missing_model', type: { type: 'string' }, nullable: 'Y', isPK: 'N', properties: {} },
          ],
        },
      ],
    },
    {
      non_null_overrides: {
        'T_PART.r_and_o': { reason: 'active override (R ∩ O)' },
        'T_PART.o_nonnull_src': { reason: 'stale: source non-null' },
        'T_PART.o_nullable_model': { reason: 'stale: model nullable' },
        'T_PART.o_missing_model': { reason: 'stale: missing from model' },
        'T_PART.o_missing_src': { reason: 'stale: missing from catalog' },
      },
    },
  );

  const result = checkSourceLink(importSig, providerSig);

  const requiredSet = new Set(['T_PART.r_only', 'T_PART.r_and_o']);
  const overrideSet = new Set(Object.keys(providerSig.nonNullOverrides));
  const unionSet = new Set([...overrideSet, ...requiredSet]);

  const narrowingSet = new Set(
    result.errors.filter((e) => e.code === 'NULLABILITY_NARROWING').map((e) => `${e.table}.${e.column}`),
  );
  const staleSet = new Set(
    result.errors.filter((e) => e.code === 'STALE_OVERRIDE').map((e) => e.key),
  );
  const activeSet = new Set([...overrideSet].filter((k) => !staleSet.has(k)));

  assert.equal(activeSet.size, result.summary.nonNullOverridesActive);
  for (const key of unionSet) {
    const memberships = [narrowingSet.has(key), activeSet.has(key), staleSet.has(key)].filter(Boolean).length;
    assert.equal(memberships, 1, `Expected ${key} in exactly one partition of O ∪ R`);
  }
  assert.deepEqual([...narrowingSet].sort(), ['T_PART.r_only']);
  assert.deepEqual([...activeSet].sort(), ['T_PART.r_and_o']);
  assert.deepEqual(
    [...staleSet].sort(),
    ['T_PART.o_missing_model', 'T_PART.o_missing_src', 'T_PART.o_nonnull_src', 'T_PART.o_nullable_model'],
  );
});

test('checkSourceLink reconciles unit sets with mutually exclusive buckets, conflicts, kind mismatches, and model-only units', () => {
  const mb = { symbol: 'MB', quantity: 'data_size', scale: 1000000 };
  const kb = { symbol: 'KB', quantity: 'data_size', scale: 1000 };
  const pct = { symbol: '%', quantity: 'ratio', scale: 0.01 };
  const pktRate = { symbol: 'packets/s', quantity: 'packet_rate', scale: 1 };

  const importSig = {
    datasets: [
      {
        id: 'ds_u1',
        table: 'T_UNIT',
        grain: ['id'],
        fields: [
          { name: 'id', column: 'id', scalar: 'String', nullable: false },
          { name: 'matched_col', column: 'matched_col', scalar: 'Int', nullable: false, unit: mb },
          { name: 'matched_debt_col', column: 'matched_debt_col', scalar: 'Int', nullable: false, unit: mb },
          { name: 'omit_unlisted', column: 'omit_unlisted', scalar: 'Int', nullable: true, unit: null },
          { name: 'mismatch_unlisted', column: 'mismatch_unlisted', scalar: 'Int', nullable: true, unit: kb },
          { name: 'override_omit', column: 'override_omit', scalar: 'Int', nullable: true, unit: null },
          { name: 'override_mismatch', column: 'override_mismatch', scalar: 'Int', nullable: true, unit: kb },
          { name: 'override_no_kind', column: 'override_no_kind', scalar: 'Int', nullable: true, unit: null },
          { name: 'override_bad_kind', column: 'override_bad_kind', scalar: 'Int', nullable: true, unit: null },
          { name: 'debt_omit', column: 'debt_omit', scalar: 'String', nullable: true, unit: null },
          { name: 'debt_mismatch', column: 'debt_mismatch', scalar: 'Float', nullable: true, unit: kb },
          { name: 'debt_bad_kind', column: 'debt_bad_kind', scalar: 'Float', nullable: true, unit: kb },
          { name: 'model_only', column: 'model_only', scalar: 'Float', nullable: true, unit: pktRate },
          { name: 'debt_model_only', column: 'debt_model_only', scalar: 'Float', nullable: true, unit: pktRate },
          { name: 'debt_model_only_bad_assumed', column: 'debt_model_only_bad_assumed', scalar: 'Float', nullable: true, unit: pktRate },
          { name: 'no_unit_col', column: 'no_unit_col', scalar: 'Float', nullable: true, unit: null },
          { name: 'conflict_col', column: 'conflict_col', scalar: 'Int', nullable: true, unit: mb },
        ],
        roles: [],
      },
      {
        id: 'ds_u2',
        table: 'T_UNIT',
        grain: ['id'],
        fields: [
          { name: 'conflict_col', column: 'conflict_col', scalar: 'Int', nullable: true, unit: kb },
        ],
        roles: [],
      },
    ],
    dimensions: [],
    relations: [],
  };

  const providerSig = extractProviderSignatureFromCatalog(
    {
      datasets: [
        {
          table: 'T_UNIT',
          fields: [
            { name: 'id', type: { type: 'string' }, nullable: 'N', isPK: 'Y', properties: {} },
            { name: 'matched_col', type: { type: 'integer' }, nullable: 'N', isPK: 'N', unitName: 'megabyte', unitType: 'data_size', properties: {} },
            { name: 'matched_debt_col', type: { type: 'integer' }, nullable: 'N', isPK: 'N', unitName: 'megabyte', unitType: 'data_size', properties: {} },
            { name: 'omit_unlisted', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'percent', unitType: 'ratio', properties: {} },
            { name: 'mismatch_unlisted', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'megabyte', unitType: 'data_size', properties: {} },
            { name: 'override_omit', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'percent', unitType: 'ratio', properties: {} },
            { name: 'override_mismatch', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'megabyte', unitType: 'data_size', properties: {} },
            { name: 'override_no_kind', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'watt', unitType: 'power', properties: {} },
            { name: 'override_bad_kind', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'watt', unitType: 'power', properties: {} },
            { name: 'debt_omit', type: { type: 'string' }, nullable: 'Y', isPK: 'N', unitName: 'day', unitType: 'time', properties: {} },
            { name: 'debt_mismatch', type: { type: 'double' }, nullable: 'Y', isPK: 'N', unitName: 'megabyte', unitType: 'data_size', properties: {} },
            { name: 'debt_bad_kind', type: { type: 'double' }, nullable: 'Y', isPK: 'N', unitName: 'megabyte', unitType: 'data_size', properties: {} },
            { name: 'model_only', type: { type: 'double' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'debt_model_only', type: { type: 'double' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'debt_model_only_bad_assumed', type: { type: 'double' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'no_unit_col', type: { type: 'double' }, nullable: 'Y', isPK: 'N', properties: {} },
            { name: 'conflict_col', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'megabyte', unitType: 'data_size', properties: {} },
            { name: 'unmodeled_unit_col', type: { type: 'integer' }, nullable: 'Y', isPK: 'N', unitName: 'hertz', unitType: 'frequency', properties: {} },
          ],
        },
      ],
    },
    {
      unit_overrides: {
        'T_UNIT.override_omit': { kind: 'omit', reason: 'active omit override' },
        'T_UNIT.override_mismatch': { kind: 'mismatch', reason: 'active mismatch override' },
        'T_UNIT.override_no_kind': { reason: 'active override without explicit kind' },
        'T_UNIT.override_bad_kind': { kind: 'mismatch', reason: 'stale: wrong kind' },
        'T_UNIT.matched_col': { kind: 'omit', reason: 'stale: already matches' },
        'T_UNIT.model_only': { kind: 'omit', reason: 'stale: wrong kind for model_only' },
        'T_UNIT.no_unit_col': { kind: 'model_only', reason: 'stale: neither declares unit' },
        'T_UNIT.unmodeled_unit_col': { kind: 'omit', reason: 'stale: missing from model' },
        'T_UNIT.conflict_col': { kind: 'omit', reason: 'stale: model unit conflict' },
        'T_UNIT.ghost_col': { kind: 'omit', reason: 'stale: missing from catalog' },
      },
      legacy_unit_debt: {
        'T_UNIT.debt_omit': { kind: 'omit', reason: 'active omit debt' },
        'T_UNIT.debt_mismatch': { kind: 'mismatch', reason: 'active mismatch debt' },
        'T_UNIT.debt_model_only': { kind: 'model_only', assumed_unit: pktRate, reason: 'active model_only debt' },
        'T_UNIT.debt_model_only_bad_assumed': { kind: 'model_only', assumed_unit: kb, reason: 'stale: wrong assumed_unit' },
        'T_UNIT.debt_bad_kind': { kind: 'omit', reason: 'stale: wrong kind' },
        'T_UNIT.override_omit': { kind: 'omit', reason: 'stale: overlaps unit_overrides' },
        'T_UNIT.matched_debt_col': { kind: 'mismatch', reason: 'stale: already matches' },
      },
    },
  );

  const result = checkSourceLink(importSig, providerSig);
  assert.equal(result.ok, false);
  // Model-only units must not emit warnings or errors.
  assert.deepEqual(result.warnings, []);

  assert.equal(result.summary.unitColumnsInSource, 11);
  assert.equal(result.summary.unitColumnsMatched, 2);
  assert.equal(result.summary.missingModelUnits, 2); // omit_unlisted, override_bad_kind
  assert.equal(result.summary.unitMismatches, 2); // mismatch_unlisted, debt_bad_kind
  assert.equal(result.summary.modelUnitConflicts, 1); // conflict_col
  assert.equal(result.summary.unitOverridesActive, 3); // override_omit, override_mismatch, override_no_kind
  assert.equal(result.summary.unitDebtActive, 3); // debt_omit, debt_mismatch, debt_model_only
  assert.equal(result.summary.modelOnlyUnits, 3); // model_only, debt_model_only, debt_model_only_bad_assumed
  assert.equal(result.summary.unverifiedModelOnlyUnits, 2); // model_only, debt_model_only_bad_assumed
  assert.equal(result.summary.staleEntries, 11);

  const missingCols = result.errors.filter((e) => e.code === 'MISSING_MODEL_UNIT').map((e) => e.column).sort();
  assert.deepEqual(missingCols, ['omit_unlisted', 'override_bad_kind']);
  const omitErr = result.errors.find((e) => e.code === 'MISSING_MODEL_UNIT' && e.column === 'omit_unlisted');
  assert.deepEqual(omitErr.sourceUnit, pct);

  const mismatchCols = result.errors.filter((e) => e.code === 'UNIT_MISMATCH').map((e) => e.column).sort();
  assert.deepEqual(mismatchCols, ['debt_bad_kind', 'mismatch_unlisted']);

  const modelOnlyCols = result.errors.filter((e) => e.code === 'MODEL_ONLY_UNIT').map((e) => e.column).sort();
  assert.deepEqual(modelOnlyCols, ['debt_model_only_bad_assumed', 'model_only']);

  const conflictErrs = result.errors.filter((e) => e.code === 'MODEL_UNIT_CONFLICT');
  assert.equal(conflictErrs.length, 1);
  assert.equal(conflictErrs[0].column, 'conflict_col');
  assert.deepEqual(conflictErrs[0].datasets, ['ds_u1', 'ds_u2']);

  const staleOverrides = new Map(
    result.errors.filter((e) => e.code === 'STALE_UNIT_OVERRIDE').map((e) => [e.key, e.reason]),
  );
  assert.equal(staleOverrides.size, 7);
  assert.equal(staleOverrides.get('T_UNIT.override_bad_kind'), 'entry kind "mismatch" does not match actual "omit"');
  assert.equal(staleOverrides.get('T_UNIT.matched_col'), 'model unit already matches source unit');
  assert.equal(staleOverrides.get('T_UNIT.model_only'), 'entry kind "omit" does not match actual "model_only"');
  assert.equal(staleOverrides.get('T_UNIT.no_unit_col'), 'neither source nor model declares a unit');
  assert.equal(staleOverrides.get('T_UNIT.unmodeled_unit_col'), 'column no longer exists in model');
  assert.equal(staleOverrides.get('T_UNIT.conflict_col'), 'model column has conflicting units across datasets');
  assert.equal(staleOverrides.get('T_UNIT.ghost_col'), 'column missing from source catalog');

  const staleDebts = new Map(
    result.errors.filter((e) => e.code === 'STALE_UNIT_DEBT').map((e) => [e.key, e.reason]),
  );
  assert.equal(staleDebts.size, 4);
  assert.equal(
    staleDebts.get('T_UNIT.debt_model_only_bad_assumed'),
    'assumed_unit KB (data_size, scale=1000) does not match model unit packets/s (packet_rate, scale=1)',
  );
  assert.equal(staleDebts.get('T_UNIT.debt_bad_kind'), 'entry kind "omit" does not match actual "mismatch"');
  assert.equal(staleDebts.get('T_UNIT.override_omit'), 'already covered by unit_overrides');
  assert.equal(staleDebts.get('T_UNIT.matched_debt_col'), 'model unit already matches source unit');
});

test('checkSourceLink validates unit_unconfirmed premises and requires an inference record', () => {
  const pct = { symbol: '%', quantity: 'ratio', scale: 0.01 };
  const kb = { symbol: 'KB', quantity: 'data_size', scale: 1000 };
  const column = (name, extra = {}) => ({
    name, type: { type: 'integer' }, nullable: 'Y', isPK: 'N', properties: {}, ...extra,
  });
  const field = (name, unit = null) => ({ name, column: name, scalar: 'Int', nullable: true, unit });
  const percent = { unitName: 'percent', unitType: 'ratio' };
  const record = { reason: 'recorded', inference: { evidence: [{ kind: 'test', ref: 'r', text: 't' }] } };

  const importSig = {
    datasets: [
      {
        id: 'ds_a', table: 'T_UNC', grain: ['id'], roles: [],
        fields: [
          field('und_ok'), field('und_model_declared', kb), field('und_source_declared'), field('und_no_record'),
          field('und_bad_kind'), field('dis_ok', pct), field('dis_diverged', kb), field('dis_no_unit'),
          field('dis_conflict', pct),
        ],
      },
      { id: 'ds_b', table: 'T_UNC', grain: ['id'], roles: [], fields: [field('dis_conflict', kb)] },
    ],
    dimensions: [],
    relations: [],
  };

  const providerSig = extractProviderSignatureFromCatalog(
    {
      datasets: [
        {
          table: 'T_UNC',
          fields: [
            column('und_ok'), column('und_model_declared'), column('und_source_declared', percent),
            column('und_no_record'), column('und_bad_kind'), column('dis_ok', percent),
            column('dis_diverged', percent), column('dis_no_unit'), column('dis_conflict', percent),
            column('src_only'),
          ],
        },
      ],
    },
    {
      excluded_tables: {},
      unit_unconfirmed: {
        'T_UNC.und_ok': { kind: 'undeclared', ...record },
        'T_UNC.und_model_declared': { kind: 'undeclared', ...record },
        'T_UNC.und_source_declared': { kind: 'undeclared', ...record },
        'T_UNC.und_no_record': { kind: 'undeclared', reason: 'recorded' },
        'T_UNC.und_bad_kind': { kind: 'pending', ...record },
        'T_UNC.dis_ok': { kind: 'disputed', ...record },
        'T_UNC.dis_diverged': { kind: 'disputed', ...record },
        'T_UNC.dis_no_unit': { kind: 'disputed', ...record },
        'T_UNC.dis_conflict': { kind: 'disputed', ...record },
        'T_UNC.src_only': { kind: 'undeclared', ...record },
        'T_UNC.ghost': { kind: 'undeclared', ...record },
      },
    },
  );

  const result = checkSourceLink(importSig, providerSig);
  assert.equal(result.summary.unitUnconfirmedActive, 3); // und_ok, und_no_record, dis_ok
  const stale = new Map(
    result.errors.filter((e) => e.code === 'STALE_UNIT_UNCONFIRMED').map((e) => [e.key, e.reason]),
  );
  assert.equal(stale.get('T_UNC.und_model_declared'), 'model now declares a unit');
  assert.equal(stale.get('T_UNC.und_source_declared'), 'source catalog now declares a unit');
  assert.equal(stale.get('T_UNC.und_bad_kind'), 'unknown kind "pending"');
  assert.equal(stale.get('T_UNC.dis_diverged'), 'catalog and model no longer agree on a declared unit');
  assert.equal(stale.get('T_UNC.dis_no_unit'), 'catalog and model no longer agree on a declared unit');
  assert.equal(stale.get('T_UNC.dis_conflict'), 'model column has conflicting units across datasets');
  assert.equal(stale.get('T_UNC.src_only'), 'column no longer exists in model');
  assert.equal(stale.get('T_UNC.ghost'), 'column missing from source catalog');
  assert.equal(stale.size, 8);

  const noRecord = result.errors.filter((e) => e.code === 'UNIT_UNCONFIRMED_NO_RECORD').map((e) => e.key);
  assert.deepEqual(noRecord, ['T_UNC.und_no_record']);
});

test('verifySqliteAgainstSignature detects OVERRIDE_FALSIFIED_BY_DATA and MODEL_NON_NULL_FALSIFIED_BY_DATA including reserved column names', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'source-link-sqlite-'));
  try {
    const dbPath = join(workDir, 'test.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE T_ITEMS (
        id TEXT NOT NULL,
        "type" TEXT,
        override_col TEXT
      );
      INSERT INTO T_ITEMS (id, "type", override_col) VALUES
        ('i1', NULL, 'ok'),
        ('i2', 'switch', NULL);
    `);
    db.close();

    const importSig = {
      datasets: [
        {
          id: 'items',
          table: 'T_ITEMS',
          grain: ['id'],
          fields: [
            { name: 'id', column: 'id', scalar: 'String', nullable: false },
            { name: 'item_type', column: 'type', scalar: 'String', nullable: false },
            { name: 'override_col', column: 'override_col', scalar: 'String', nullable: false },
          ],
          roles: [],
        },
      ],
      dimensions: [],
      relations: [],
    };
    const providerSig = {
      nonNullOverrides: {
        'T_ITEMS.override_col': { reason: 'claimed non-null' },
      },
    };

    const result = verifySqliteAgainstSignature(dbPath, importSig, providerSig);
    assert.equal(result.ok, false);
    assert.equal(result.checkedColumns, 3);
    const codes = result.errors.map((e) => `${e.code}:${e.column}`).sort();
    assert.deepEqual(codes, [
      'MODEL_NON_NULL_FALSIFIED_BY_DATA:type',
      'OVERRIDE_FALSIFIED_BY_DATA:override_col',
    ]);

    const cleanDbPath = join(workDir, 'clean.sqlite');
    const cleanDb = new DatabaseSync(cleanDbPath);
    cleanDb.exec(`
      CREATE TABLE T_ITEMS (id TEXT NOT NULL, "type" TEXT NOT NULL, override_col TEXT NOT NULL);
      INSERT INTO T_ITEMS VALUES ('i1', 'router', 'v1');
    `);
    cleanDb.close();
    const cleanResult = verifySqliteAgainstSignature(cleanDbPath, importSig, providerSig);
    assert.equal(cleanResult.ok, true);
    assert.equal(cleanResult.errors.length, 0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('regression check on real icloud generation-contract, source_catalog, and source_exceptions', () => {
  const contractJson = JSON.parse(
    readFileSync(join(WORKTREE_ROOT, 'icloud_model/data/generation-contract.json'), 'utf8'),
  );
  const catalogJson = JSON.parse(
    readFileSync(join(WORKTREE_ROOT, 'icloud_model/data/source_catalog.json'), 'utf8'),
  );
  const exceptionsJson = JSON.parse(
    readFileSync(join(WORKTREE_ROOT, 'icloud_model/data/source_exceptions.json'), 'utf8'),
  );
  const termMappingsJson = JSON.parse(
    readFileSync(join(WORKTREE_ROOT, 'icloud_model/data/knowledge_term_mappings.json'), 'utf8'),
  );

  const importSig = extractImportSignatureFromContract(contractJson);
  const providerSig = extractProviderSignatureFromCatalog(catalogJson, exceptionsJson, termMappingsJson);
  const result = checkSourceLink(importSig, providerSig);

  assert.equal(result.summary.tablesInCatalog, 44);
  assert.equal(result.summary.tablesInModel, 44);
  assert.equal(result.summary.errorsByCode.MISSING_SOURCE_TABLE ?? 0, 0);
  assert.equal(result.summary.errorsByCode.UNMODELED_SOURCE_TABLE ?? 0, 0);
  assert.equal(result.summary.errorsByCode.MISSING_SOURCE_COLUMN ?? 0, 0);
  assert.equal(result.summary.errorsByCode.SCALAR_TYPE_MISMATCH ?? 0, 0);
  assert.equal(result.summary.nonNullOverridesActive, 1);
  assert.equal(result.summary.staleEntries, 0);
  assert.equal(result.summary.unitColumnsInSource, 84);
  assert.equal(result.summary.unitColumnsMatched, 84);
  assert.equal(result.summary.missingModelUnits, 0);
  assert.equal(result.summary.unitMismatches, 0);
  assert.equal(result.summary.modelUnitConflicts, 0);
  assert.equal(result.summary.unitOverridesActive, 0);
  assert.equal(result.summary.unitDebtActive, 8);
  assert.equal(result.summary.unitUnconfirmedActive, 15);
  assert.equal(result.summary.modelOnlyUnits, 8);
  assert.equal(result.summary.unverifiedModelOnlyUnits, 0);
  assert.equal(result.summary.errorsByCode.MISSING_MODEL_UNIT ?? 0, 0);
  assert.equal(result.summary.errorsByCode.UNIT_MISMATCH ?? 0, 0);
  assert.equal(result.summary.errorsByCode.MODEL_ONLY_UNIT ?? 0, 0);
  assert.equal(result.summary.errorsByCode.MODEL_UNIT_CONFLICT ?? 0, 0);
  assert.equal(result.summary.errorsByCode.STALE_UNIT_OVERRIDE ?? 0, 0);
  assert.equal(result.summary.errorsByCode.STALE_UNIT_DEBT ?? 0, 0);
  assert.equal(result.summary.nullabilityNarrowing, 0);
  assert.equal(result.summary.nullabilityWidening, 0);
  assert.equal(result.summary.nullableFkOneCardinality, 0);
  assert.equal(result.summary.missingEnumWires, 0);
  assert.equal(result.summary.enumColumnsWithValues, 81);
  assert.equal(result.summary.enumColumnsMatched, 81);
  assert.equal(result.summary.unpublishedCatalogEnums, 0);
  assert.equal(result.summary.enumOverridesActive, 0);
  assert.equal(result.summary.enumDebtActive, 0);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.summary.errorsByCode.NULLABILITY_NARROWING ?? 0, 0);
  assert.equal(result.summary.errorsByCode.NULLABLE_FK_WITH_ONE_CARDINALITY ?? 0, 0);

  const expectedMembers = [
    ['network_device', 'device_class', 'ne.category.ap', 'Ap'],
    ['network_device', 'device_class', 'ne.category.tianguan', 'Tianguan'],
    ['server_psu', 'work_mode', 'Active', 'Active'],
    ['server_psu', 'work_mode', 'Backup', 'Standby'],
    ['server_psu', 'redundancy_mode', 'Sharing', 'LoadBalancing'],
    ['server_psu', 'redundancy_mode', 'Failover', 'ActiveStandby'],
    ['server_psu', 'redundancy_mode', 'N+1', 'NPlusOne'],
    ['server_psu', 'redundancy_mode', 'N+N', 'NPlusN'],
    ['network_slot', 'function_type', 'FAN', 'Fan'],
    ['network_slot', 'function_type', 'PWR', 'Pwr'],
    ['network_slot', 'function_type', 'OTHER', 'Other'],
    ['source_SYS_Chassis', 'model', '39', 'DiskEnclosure4uSas75'],
    ['source_SYS_Chassis', 'model', '67', 'DiskEnclosure2uSas25'],
    ['source_SYS_Chassis', 'model', '69', 'DiskEnclosure4uSas24'],
    ['source_SYS_Chassis', 'model', '112', 'FourControllerEnclosure4u'],
  ];
  for (const [dataset, id, wire, member] of expectedMembers) {
    const dimension = contractJson.model.dimensions.find(d => d.dataset === dataset && d.id === id);
    const members = dimension.values.filter(value => value.wires.some(w => w.Text === wire));
    assert.deepEqual(members.map(value => value.id), [member], `${dataset}.${id}: ${wire}`);
  }

  const slotCardDim = contractJson.model.dimensions.find(
    (d) => d.dataset === 'network_slot' && d.id === 'slot_is_daughter_card',
  );
  assert.ok(slotCardDim);
  assert.equal(slotCardDim.values.find((v) => v.id === 'DaughterCard')?.wires.some((w) => w.Bool === true), true);
  assert.equal(slotCardDim.values.find((v) => v.id === 'MainBoard')?.wires.some((w) => w.Bool === false), true);

  const wasmPath = join(WORKTREE_ROOT, 'dist/ic-model.wasm');
  if (existsSync(wasmPath)) {
    const wasmBytes = readFileSync(wasmPath);
    const knowledge = extractKnowledgeFromWasm(wasmBytes);
    assert.ok(knowledge);
    const cnRes = checkKnowledgeChinese(knowledge, providerSig);
    assert.equal(cnRes.ok, true, JSON.stringify(cnRes.errors));
    assert.equal(cnRes.summary.knowledgeCnOverridesActive, 0);
    assert.equal(cnRes.summary.termMappingsActive, 25);
    assert.equal(cnRes.summary.staleEntries, 0);
  }

  const enterpriseFrameErrors = result.errors.filter(
    (e) =>
      e.table === 'EnterpriseFrame' ||
      e.fromTable === 'EnterpriseFrame' ||
      e.toTable === 'EnterpriseFrame',
  );
  assert.deepEqual(enterpriseFrameErrors, []);
});

test('CLI check-source-link.mjs supports --json, --report-only, and exits 1 on errors', () => {
  const cliPath = join(WORKTREE_ROOT, 'scripts/check-source-link.mjs');
  const contractPath = 'icloud_model/data/generation-contract.json';
  const runCli = (...args) => spawnSync(process.execPath, [cliPath, ...args], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
  });

  const passRun = runCli('--contract', contractPath, '--json');
  assert.equal(passRun.status, 0, passRun.stderr);
  const parsed = JSON.parse(passRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.tablesInCatalog, 44);
  assert.equal(parsed.summary.tablesInModel, 44);
  assert.equal(parsed.summary.nullabilityNarrowing, 0);
  assert.equal(parsed.summary.nullabilityWidening, 0);
  assert.equal(parsed.summary.nonNullOverridesActive, 1);
  assert.equal(parsed.summary.staleEntries, 0);
  assert.equal(parsed.summary.unitColumnsInSource, 84);
  assert.equal(parsed.summary.unitColumnsMatched, 84);
  assert.equal(parsed.summary.missingModelUnits, 0);
  assert.equal(parsed.summary.unitMismatches, 0);
  assert.equal(parsed.summary.modelUnitConflicts, 0);
  assert.equal(parsed.summary.unitOverridesActive, 0);
  assert.equal(parsed.summary.unitDebtActive, 8);
  assert.equal(parsed.summary.unitUnconfirmedActive, 15);
  assert.equal(parsed.summary.modelOnlyUnits, 8);
  assert.equal(parsed.summary.unverifiedModelOnlyUnits, 0);
  assert.equal(parsed.summary.nullableFkOneCardinality, 0);
  assert.equal(parsed.summary.missingEnumWires, 0);
  assert.equal(parsed.summary.enumColumnsWithValues, 81);
  assert.equal(parsed.summary.enumColumnsMatched, 81);
  assert.equal(parsed.summary.unpublishedCatalogEnums, 0);
  assert.equal(parsed.summary.enumOverridesActive, 0);
  assert.equal(parsed.summary.enumDebtActive, 0);

  const humanPassRun = runCli('--contract', contractPath);
  assert.equal(humanPassRun.status, 0, humanPassRun.stderr);
  assert.match(
    humanPassRun.stdout,
    /Units: 84\/84 matched \| Unit overrides: 0 \| Unit debt: 8 \| Unit unconfirmed: 15 \| Model-only: 8/,
  );

  const workDir = mkdtempSync(join(tmpdir(), 'source-link-cli-'));
  try {
    const contract = JSON.parse(readFileSync(join(WORKTREE_ROOT, contractPath), 'utf8'));
    const deviceClass = contract.model.dimensions.find(d => d.dataset === 'network_device' && d.id === 'device_class');
    const ap = deviceClass.values.find(value => value.id === 'Ap');
    ap.wires = ap.wires.filter(w => w.Text !== 'ne.category.ap');
    const brokenContractPath = join(workDir, 'generation-contract.json');
    writeFileSync(brokenContractPath, JSON.stringify(contract));

    const reportOnlyRun = runCli('--contract', brokenContractPath, '--json', '--report-only');
    assert.equal(reportOnlyRun.status, 0, reportOnlyRun.stderr);
    const report = JSON.parse(reportOnlyRun.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.summary.missingEnumWires, 1);
    assert.equal(report.summary.errorsByCode.MISSING_ENUM_WIRE, 1);

    const failRun = runCli('--contract', brokenContractPath);
    assert.equal(failRun.status, 1);
    assert.match(failRun.stdout, /Source-Link Check: FAILED/);
    assert.match(failRun.stdout, /ne\.category\.ap/);

    // Regression guard: dropping PhysicalServerDisk.capacity unit must fail with MISSING_MODEL_UNIT.
    const unitBrokenContract = JSON.parse(readFileSync(join(WORKTREE_ROOT, contractPath), 'utf8'));
    const diskDs = unitBrokenContract.model.datasets.find((d) => d.id === 'source_PhysicalServerDisk');
    const diskCap = diskDs.fields.find((f) => f.column === 'capacity');
    diskCap.unit = null;
    const unitBrokenPath = join(workDir, 'generation-contract-unit-broken.json');
    writeFileSync(unitBrokenPath, JSON.stringify(unitBrokenContract));

    const unitFailRun = runCli('--contract', unitBrokenPath, '--json');
    assert.equal(unitFailRun.status, 1);
    const unitFailReport = JSON.parse(unitFailRun.stdout);
    assert.equal(unitFailReport.ok, false);
    assert.equal(unitFailReport.summary.errorsByCode.MISSING_MODEL_UNIT, 1);
    assert.ok(
      unitFailReport.errors.some(
        (e) =>
          e.code === 'MISSING_MODEL_UNIT' &&
          e.table === 'PhysicalServerDisk' &&
          e.column === 'capacity',
      ),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Rule A (UNPUBLISHED_CATALOG_ENUM): detects bare String catalog enums, respects heuristics, and reconciles enum_overrides and legacy_enum_debt', () => {
  assert.equal(MAX_CLOSED_ENUM_VALUES, 64);

  // Heuristic exclusions via isClosedCatalogEnum
  assert.equal(isClosedCatalogEnum(null), false);
  assert.equal(
    isClosedCatalogEnum({ enumSource: 'dte.enum.values', enumEntries: [] }),
    false,
  );
  assert.equal(
    isClosedCatalogEnum({
      enumSource: 'dte.enum.values',
      enumEntries: [
        { value: '-1', valueDesc: '--', valueDescCn: '--' },
        { value: '', valueDesc: 'N/A', valueDescCn: 'n/a' },
      ],
    }),
    false,
  );
  assert.equal(
    isClosedCatalogEnum({
      enumSource: 'dte.enum.values',
      enumEntries: [
        { value: '1', valueDesc: 'A', valueDescCn: '--' },
        { value: '2', valueDesc: 'B', valueDescCn: '' },
      ],
    }),
    false,
  );
  assert.equal(
    isClosedCatalogEnum({
      enumSource: 'dte.enum.values',
      enumEntries: [{ value: '1', valueDesc: 'OLT', valueDescCn: 'OLT' }],
    }),
    true,
  );
  assert.equal(
    isClosedCatalogEnum({
      enumSource: 'dte.enum.values',
      enumEntries: [
        { value: '-1', valueDesc: '--', valueDescCn: '--' },
        { value: '1', valueDesc: '2.4G', valueDescCn: '2.4G' },
      ],
    }),
    true,
  );
  assert.equal(
    isClosedCatalogEnum({
      enumSource: 'dte.enum.values',
      enumEntries: Array.from({ length: 65 }, (_, i) => ({
        value: String(i),
        valueDesc: `v${i}`,
        valueDescCn: `值${i}`,
      })),
    }),
    false,
  );
  assert.equal(
    isClosedCatalogEnum({
      enumSource: 'type.symbols',
      enumEntries: [{ value: 'A', valueDesc: 'A', valueDescCn: null }],
    }),
    true,
  );
  assert.equal(
    isClosedCatalogEnum({
      enumSource: 'enum_recoveries',
      enumEntries: [{ value: '1', valueDesc: 'up', valueDescCn: null }],
    }),
    true,
  );

  const makeImport = (withWires = false) => ({
    datasets: [
      {
        id: 'ds_enum',
        table: 'T_ENUM',
        grain: ['id'],
        fields: [
          { name: 'id', column: 'id', scalar: 'String', nullable: false },
          { name: 'func_type', column: 'func_type', scalar: 'String', nullable: true },
          { name: 'empty_enum', column: 'empty_enum', scalar: 'String', nullable: true },
          { name: 'sentinel_enum', column: 'sentinel_enum', scalar: 'String', nullable: true },
          { name: 'no_cn_enum', column: 'no_cn_enum', scalar: 'String', nullable: true },
          { name: 'big_enum', column: 'big_enum', scalar: 'String', nullable: true },
          { name: 'override_col', column: 'override_col', scalar: 'String', nullable: true },
          { name: 'debt_col', column: 'debt_col', scalar: 'String', nullable: true },
          { name: 'already_pub', column: 'already_pub', scalar: 'String', nullable: true },
        ],
        roles: [],
      },
    ],
    dimensions: [
      ...(withWires
        ? [
            {
              dataset: 'ds_enum',
              id: 'func_type',
              column: 'func_type',
              halfOpen: false,
              wires: ['FAN', 'PWR', 'OTHER'],
            },
          ]
        : []),
      {
        dataset: 'ds_enum',
        id: 'already_pub',
        column: 'already_pub',
        halfOpen: false,
        wires: ['X', 'Y'],
      },
    ],
    relations: [],
  });

  const makeCatalog = () => ({
    datasets: [
      {
        table: 'T_ENUM',
        fields: [
          { name: 'id', type: { type: 'string' }, nullable: 'N', isPK: 'Y', properties: {} },
          {
            name: 'func_type',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([
                { value: 'FAN', valueDesc: 'FAN', valueDesc_cn: '风扇' },
                { value: 'PWR', valueDesc: 'PWR', valueDesc_cn: '电源' },
                { value: 'OTHER', valueDesc: 'OTHER', valueDesc_cn: '其他' },
              ]),
            },
          },
          {
            name: 'empty_enum',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: { 'dte.enum.values': '[]' },
          },
          {
            name: 'sentinel_enum',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([{ value: '-1', valueDesc: '--', valueDesc_cn: '--' }]),
            },
          },
          {
            name: 'no_cn_enum',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([
                { value: '1', valueDesc: 'A', valueDesc_cn: 'N/A' },
                { value: '2', valueDesc: 'B', valueDesc_cn: '' },
              ]),
            },
          },
          {
            name: 'big_enum',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify(
                Array.from({ length: 65 }, (_, i) => ({
                  value: String(i),
                  valueDesc: `v${i}`,
                  valueDesc_cn: `项${i}`,
                })),
              ),
            },
          },
          {
            name: 'override_col',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([{ value: '1', valueDesc: 'up', valueDesc_cn: '正常' }]),
            },
          },
          {
            name: 'debt_col',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([{ value: '1', valueDesc: 'up', valueDesc_cn: '正常' }]),
            },
          },
          {
            name: 'already_pub',
            type: { type: 'enum', symbols: ['X', 'Y'] },
            nullable: 'Y',
            isPK: 'N',
            properties: {},
          },
          {
            name: 'unmodeled_enum',
            type: { type: 'enum', symbols: ['U1', 'U2'] },
            nullable: 'Y',
            isPK: 'N',
            properties: {},
          },
        ],
      },
    ],
  });

  // 1. Bare String model with unpublished 3-value enum fails with UNPUBLISHED_CATALOG_ENUM (and 0 MISSING_ENUM_WIRE)
  const bareProvider = extractProviderSignatureFromCatalog(makeCatalog(), {});
  const bareFail = checkSourceLink(makeImport(false), bareProvider);
  assert.equal(bareFail.ok, false);
  assert.equal(bareFail.summary.missingEnumWires, 0);
  assert.equal(bareFail.summary.unpublishedCatalogEnums, 3);
  const funcErr = bareFail.errors.find(
    (e) => e.code === 'UNPUBLISHED_CATALOG_ENUM' && e.column === 'func_type',
  );
  assert.ok(funcErr);
  assert.deepEqual(funcErr.catalogWires, ['FAN', 'PWR', 'OTHER']);
  assert.equal(funcErr.valueCount, 3);
  assert.deepEqual(funcErr.datasets, ['ds_enum']);

  // 2. Adding wires for func_type resolves func_type; overrides & debt cover override_col & debt_col
  const ledgerProvider = extractProviderSignatureFromCatalog(makeCatalog(), {
    enum_overrides: {
      'T_ENUM.override_col': { reason: 'active enum override' },
    },
    legacy_enum_debt: {
      'T_ENUM.debt_col': { reason: 'active enum debt' },
    },
  });
  const passResult = checkSourceLink(makeImport(true), ledgerProvider);
  assert.equal(passResult.ok, true);
  assert.equal(passResult.summary.unpublishedCatalogEnums, 0);
  assert.equal(passResult.summary.enumOverridesActive, 1);
  assert.equal(passResult.summary.enumDebtActive, 1);
  assert.equal(passResult.summary.staleEntries, 0);

  // 3. Stale enum_overrides and legacy_enum_debt diagnostics
  const staleProvider = extractProviderSignatureFromCatalog(makeCatalog(), {
    enum_overrides: {
      'T_ENUM.override_col': { reason: 'active' },
      'T_ENUM.ghost_col': { reason: 'missing from catalog' },
      'T_ENUM.unmodeled_enum': { reason: 'missing from model' },
      'T_ENUM.sentinel_enum': { reason: 'not a closed enum' },
      'T_ENUM.already_pub': { reason: 'already published' },
    },
    legacy_enum_debt: {
      'T_ENUM.override_col': { reason: 'overlaps override' },
      'T_ENUM.func_type': { reason: 'already published' },
    },
  });
  const staleResult = checkSourceLink(makeImport(true), staleProvider);
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.summary.enumOverridesActive, 1);
  assert.equal(staleResult.summary.enumDebtActive, 0);
  assert.equal(staleResult.summary.staleEntries, 6);

  const staleOverrides = new Map(
    staleResult.errors.filter((e) => e.code === 'STALE_ENUM_OVERRIDE').map((e) => [e.key, e.reason]),
  );
  assert.equal(staleOverrides.get('T_ENUM.ghost_col'), 'column missing from source catalog');
  assert.equal(staleOverrides.get('T_ENUM.unmodeled_enum'), 'column no longer exists in model');
  assert.equal(staleOverrides.get('T_ENUM.sentinel_enum'), 'catalog column is not a closed enum');
  assert.equal(staleOverrides.get('T_ENUM.already_pub'), 'model already publishes enum wires');

  const staleDebt = new Map(
    staleResult.errors.filter((e) => e.code === 'STALE_ENUM_DEBT').map((e) => [e.key, e.reason]),
  );
  assert.equal(staleDebt.get('T_ENUM.override_col'), 'already covered by enum_overrides');
  assert.equal(staleDebt.get('T_ENUM.func_type'), 'model already publishes enum wires');
});

test('Rule B (MISSING_CN_IN_KNOWLEDGE): validates measure & enum Chinese aliases against real ontology/src/knowledge.js', () => {
  assert.equal(GENERIC_CN_NOISE_NAMES.has('ID'), true);
  assert.equal(GENERIC_CN_NOISE_NAMES.has('名称'), true);
  assert.equal(normalizeCnText(' 设备 功率 '), '设备功率');
  assert.equal(isCheckableCnTerm('ID'), false);
  assert.equal(isCheckableCnTerm('名称'), false);
  assert.equal(isCheckableCnTerm('OLT'), false);
  assert.equal(isCheckableCnTerm('设备功率'), true);

  const knowledgeProgram = readFileSync(join(WORKTREE_ROOT, 'ontology/src/knowledge.js'), 'utf8');
  const buildPublicationData = ({
    measureAlias = null,
    variantNames = { Up: ['Up'], Down: ['Down'] },
  } = {}) => ({
    revision: 'test-v1',
    instructions: [
      [
        'types',
        [
          {
            id: 'test::PortStatus',
            name: 'test::PortStatus',
            kind: 'Enum',
            inline: false,
            representation: 'String',
            arguments: [],
            field_types: [],
            dependencies: ['String'],
            reverse_references: false,
            unit: null,
            calculations: null,
            variants: [
              { name: 'Up', names: variantNames.Up, payload: null },
              { name: 'Down', names: variantNames.Down, payload: null },
            ],
          },
        ],
      ],
      [
        'field_types',
        [
          { id: 'String', text: 'String', references: [] },
          { id: 'Float', text: 'Float', references: [] },
          {
            id: 'test::PortStatus',
            text: 'types/test%3A%3APortStatus',
            references: ['types/test%3A%3APortStatus'],
          },
        ],
      ],
      [
        'dataset',
        {
          id: 'ds_kpi',
          source: 'T_KPI',
          grain: ['id'],
          clock: null,
          kind: 'Metric',
          scope: [],
          references: [],
          subjects: [],
          roles: [],
          description: null,
          fields: [
            {
              name: 'id',
              column: 'id',
              type: 'String',
              storage_type: 'String',
              nullable: false,
              key: true,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'label_name',
              column: 'label_name',
              type: 'String',
              storage_type: 'String',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'port_status',
              column: 'port_status',
              type: 'test::PortStatus',
              storage_type: 'String',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'system_power',
              column: 'system_power',
              type: 'Float',
              storage_type: 'Float',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
          ],
          bindings: [],
          domains: [
            {
              id: 'port_status',
              input: {
                op: 'column',
                input: { name: 'port_status', nullable: true, type: 'test::PortStatus' },
              },
              nullable: true,
              projectable: true,
              filters: ['Eq'],
              definition: { type: 'test::PortStatus', wire: 'String', order: [] },
            },
          ],
          samples: [
            {
              definition: {
                name: 'power_stats',
                type: 'Float',
                mean_type: 'Float',
                primary: 'Mean',
                summaries: [],
              },
              field: 'system_power',
              nullable: true,
              names: [{ publish: 'system_power_avg', statistic: 'Mean' }],
            },
          ],
          member_texts: [],
          member_aliases: measureAlias
            ? [{ kind: 'Measure', id: 'system_power_avg', label: measureAlias }]
            : [],
        },
      ],
      [
        'capabilities',
        {
          dimensions: [
            {
              dataset: 'ds_kpi',
              id: 'port_status',
              field: 'port_status',
              half_open: false,
              canonical_values: [
                { id: 'Up', label: 'Up', wires: [{ Text: '1' }] },
                { id: 'Down', label: 'Down', wires: [{ Text: '2' }] },
              ],
            },
          ],
          measures: [
            {
              dataset: 'ds_kpi',
              id: 'system_power_avg',
              anchor_field: 'system_power',
              aggregate: 'Avg',
              computed: null,
              observation_count: null,
              predicate: null,
              sampling: null,
              statistics: null,
            },
          ],
          relations: [],
          links: [],
        },
      ],
      ['relations', { relations: [], alternatives: [] }],
    ],
  });

  const runKnowledge = (data) => new Function('data', knowledgeProgram)(data);

  const makeCatalog = () => ({
    datasets: [
      {
        table: 'T_KPI',
        fields: [
          {
            name: 'id',
            columnType: 'dimension',
            businessName_cn: 'ID',
            type: { type: 'string' },
            nullable: 'N',
            isPK: 'Y',
            properties: {},
          },
          {
            name: 'label_name',
            columnType: 'measure',
            businessName_cn: '名称',
            type: { type: 'double' },
            nullable: 'Y',
            isPK: 'N',
            properties: {},
          },
          {
            name: 'port_status',
            columnType: 'dimension',
            businessName_cn: '端口状态',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([
                { value: '1', valueDesc: 'up', valueDesc_cn: '正常' },
                { value: '2', valueDesc: 'down', valueDesc_cn: '故障' },
              ]),
            },
          },
          {
            name: 'system_power',
            columnType: 'measure',
            businessName_cn: '设备功率',
            type: { type: 'double' },
            nullable: 'Y',
            isPK: 'N',
            properties: {},
          },
        ],
      },
    ],
  });

  // 1. Missing both measure CN alias and enum value CN aliases
  const missingBoth = checkKnowledgeChinese(
    runKnowledge(buildPublicationData()),
    extractProviderSignatureFromCatalog(makeCatalog(), {}),
  );
  assert.equal(missingBoth.ok, false);
  assert.equal(missingBoth.summary.measureCnChecked, 1);
  assert.equal(missingBoth.summary.measureCnMatched, 0);
  assert.equal(missingBoth.summary.enumValueCnChecked, 2);
  assert.equal(missingBoth.summary.enumValueCnMatched, 0);
  assert.equal(missingBoth.summary.missingCnInKnowledge, 2);

  const measureErr = missingBoth.errors.find(
    (e) => e.code === 'MISSING_CN_IN_KNOWLEDGE' && e.kind === 'measure',
  );
  assert.ok(measureErr);
  assert.equal(measureErr.column, 'system_power');
  assert.equal(measureErr.expectedCn, '设备功率');
  assert.deepEqual(measureErr.members, ['ds_kpi.system_power_avg']);

  const enumErr = missingBoth.errors.find(
    (e) => e.code === 'MISSING_CN_IN_KNOWLEDGE' && e.kind === 'enum_value',
  );
  assert.ok(enumErr);
  assert.equal(enumErr.column, 'port_status');
  assert.deepEqual(enumErr.missingValues, [
    { wire: '1', expectedCn: '正常' },
    { wire: '2', expectedCn: '故障' },
  ]);

  // 2. Adding Chinese measure alias and Chinese variant names makes it pass
  const aligned = checkKnowledgeChinese(
    runKnowledge(
      buildPublicationData({
        measureAlias: '平均设备功率',
        variantNames: { Up: ['Up', '正常'], Down: ['Down', '故障'] },
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {}),
  );
  assert.equal(aligned.ok, true);
  assert.equal(aligned.summary.measureCnChecked, 1);
  assert.equal(aligned.summary.measureCnMatched, 1);
  assert.equal(aligned.summary.enumValueCnChecked, 2);
  assert.equal(aligned.summary.enumValueCnMatched, 2);
  assert.equal(aligned.summary.missingCnInKnowledge, 0);

  // 3. knowledge_cn_overrides & legacy_knowledge_cn_debt exemptions and stale/wrong-kind/overlap checks
  const exempted = checkKnowledgeChinese(
    runKnowledge(buildPublicationData()),
    extractProviderSignatureFromCatalog(makeCatalog(), {
      knowledge_cn_overrides: {
        'T_KPI.system_power': { kind: 'measure', reason: 'exempted measure' },
      },
      legacy_knowledge_cn_debt: {
        'T_KPI.port_status': { kind: 'enum_value', reason: 'legacy enum debt' },
      },
    }),
  );
  assert.equal(exempted.ok, true);
  assert.equal(exempted.summary.knowledgeCnOverridesActive, 1);
  assert.equal(exempted.summary.knowledgeCnDebtActive, 1);
  assert.equal(exempted.summary.staleEntries, 0);

  const staleLedger = checkKnowledgeChinese(
    runKnowledge(
      buildPublicationData({
        measureAlias: '设备功率',
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {
      knowledge_cn_overrides: {
        'T_KPI.system_power': { kind: 'measure', reason: 'stale: already covered' },
        'T_KPI.port_status': { kind: 'measure', reason: 'stale: wrong kind' },
        'T_KPI.ghost': { kind: 'measure', reason: 'stale: missing from catalog' },
      },
      legacy_knowledge_cn_debt: {
        'T_KPI.port_status': { kind: 'enum_value', reason: 'stale: overlaps override' },
        'T_KPI.label_name': { kind: 'measure', reason: 'stale: noise name' },
      },
    }),
  );
  assert.equal(staleLedger.ok, false);
  assert.equal(staleLedger.summary.staleEntries, 5);
  assert.equal(staleLedger.summary.missingCnInKnowledge, 1); // port_status uncovered due to wrong kind
  const staleOverrideReasons = new Map(
    staleLedger.errors
      .filter((e) => e.code === 'STALE_KNOWLEDGE_CN_OVERRIDE')
      .map((e) => [e.key, e.reason]),
  );
  assert.equal(
    staleOverrideReasons.get('T_KPI.system_power'),
    'knowledge already covers source Chinese labels',
  );
  assert.equal(
    staleOverrideReasons.get('T_KPI.port_status'),
    'entry kind "measure" does not match actual "enum_value"',
  );
  assert.equal(staleOverrideReasons.get('T_KPI.ghost'), 'column missing from source catalog');

  const staleDebtReasons = new Map(
    staleLedger.errors
      .filter((e) => e.code === 'STALE_KNOWLEDGE_CN_DEBT')
      .map((e) => [e.key, e.reason]),
  );
  assert.equal(
    staleDebtReasons.get('T_KPI.port_status'),
    'already covered by knowledge_cn_overrides',
  );
  assert.equal(
    staleDebtReasons.get('T_KPI.label_name'),
    'column has no checkable Chinese measure or enum dimension in knowledge',
  );
});

test('parseBooleanValueSemantics parses {true, false} labels and rejects invalid inputs', () => {
  assert.deepEqual(
    parseBooleanValueSemantics('是否子卡，区分单板与子卡；枚举及其业务含义：{true :\'子卡\',false:\'单板\'}'),
    { trueLabel: '子卡', falseLabel: '单板' },
  );
  assert.deepEqual(
    parseBooleanValueSemantics('{ false : "停用" , true : "启用" }'),
    { trueLabel: '启用', falseLabel: '停用' },
  );
  assert.deepEqual(
    parseBooleanValueSemantics("{true: ' 是 ', false: ' 否 '}"),
    { trueLabel: '是', falseLabel: '否' },
  );
  assert.equal(parseBooleanValueSemantics(null), null);
  assert.equal(parseBooleanValueSemantics(undefined), null);
  assert.equal(parseBooleanValueSemantics(''), null);
  assert.equal(parseBooleanValueSemantics('是否端口'), null);
  assert.equal(parseBooleanValueSemantics("{true: '是'}"), null);
  assert.equal(parseBooleanValueSemantics("{true: '', false: '否'}"), null);
  assert.equal(parseBooleanValueSemantics("{not_true: 'a', false: 'b'}"), null);
});

test('checkKnowledgeChinese enforces strict CJK matching on enum values, boolean_semantics gate, and dimensionCn metrics', () => {
  const knowledgeProgram = readFileSync(join(WORKTREE_ROOT, 'ontology/src/knowledge.js'), 'utf8');
  const runKnowledge = (data) => new Function('data', knowledgeProgram)(data);

  const buildData = ({
    variantNames = { Lldp: ['Lldp'], Sas: ['Sas'] },
    cardAliases = [],
    cardText = null,
    portNameAlias = null,
  } = {}) => ({
    revision: 'strict-bool-test-v1',
    instructions: [
      [
        'types',
        [
          {
            id: 'test::LinkOrDisk',
            name: 'test::LinkOrDisk',
            kind: 'Enum',
            inline: false,
            representation: 'String',
            arguments: [],
            field_types: [],
            dependencies: ['String'],
            reverse_references: false,
            unit: null,
            calculations: null,
            variants: [
              { name: 'Lldp', names: variantNames.Lldp, payload: null },
              { name: 'Sas', names: variantNames.Sas, payload: null },
            ],
          },
        ],
      ],
      [
        'field_types',
        [
          { id: 'String', text: 'String', references: [] },
          { id: 'Bool', text: 'Bool', references: [] },
          {
            id: 'test::LinkOrDisk',
            text: 'types/test%3A%3ALinkOrDisk',
            references: ['types/test%3A%3ALinkOrDisk'],
          },
        ],
      ],
      [
        'dataset',
        {
          id: 'ds_slot',
          source: 'T_SLOT',
          grain: ['id'],
          clock: null,
          kind: 'Entity',
          scope: [],
          references: [],
          subjects: [],
          roles: [],
          description: null,
          fields: [
            {
              name: 'id',
              column: 'id',
              type: 'String',
              storage_type: 'String',
              nullable: false,
              key: true,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'link_type',
              column: 'link_type',
              type: 'test::LinkOrDisk',
              storage_type: 'String',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'is_daughter_card',
              column: 'is_daughter_card',
              type: 'Bool',
              storage_type: 'Bool',
              nullable: false,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'port_name',
              column: 'port_name',
              type: 'String',
              storage_type: 'String',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
          ],
          bindings: [],
          domains: [
            {
              id: 'link_type',
              input: {
                op: 'column',
                input: { name: 'link_type', nullable: true, type: 'test::LinkOrDisk' },
              },
              nullable: true,
              projectable: true,
              filters: ['Eq'],
              definition: { type: 'test::LinkOrDisk', wire: 'String', order: [] },
            },
          ],
          samples: [],
          member_texts: cardText
            ? [{ kind: 'Dimension', id: 'is_daughter_card', text: cardText }]
            : [],
          member_aliases: [
            ...cardAliases.map((label) => ({ kind: 'Dimension', id: 'is_daughter_card', label })),
            ...(portNameAlias ? [{ kind: 'Dimension', id: 'port_name', label: portNameAlias }] : []),
          ],
        },
      ],
      [
        'capabilities',
        {
          dimensions: [
            {
              dataset: 'ds_slot',
              id: 'link_type',
              field: 'link_type',
              half_open: false,
              canonical_values: [
                { id: 'Lldp', label: 'Lldp', wires: [{ Text: '1' }] },
                { id: 'Sas', label: 'Sas', wires: [{ Text: 'sas_disk' }] },
              ],
            },
            {
              dataset: 'ds_slot',
              id: 'is_daughter_card',
              field: 'is_daughter_card',
              half_open: false,
              canonical_values: [],
            },
            {
              dataset: 'ds_slot',
              id: 'port_name',
              field: 'port_name',
              half_open: false,
              canonical_values: [],
            },
          ],
          measures: [],
          relations: [],
          links: [],
        },
      ],
      ['relations', { relations: [], alternatives: [] }],
    ],
  });

  const makeCatalog = () => ({
    datasets: [
      {
        table: 'T_SLOT',
        fields: [
          {
            name: 'id',
            columnType: 'dimension',
            businessName_cn: 'ID',
            type: { type: 'string' },
            nullable: 'N',
            isPK: 'Y',
            properties: {},
          },
          {
            name: 'link_type',
            columnType: 'dimension',
            businessName_cn: '发现类型',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([
                { value: '1', valueDesc: 'LLDP', valueDesc_cn: 'LLDP发现' },
                { value: 'sas_disk', valueDesc: 'SAS', valueDesc_cn: 'SAS盘' },
              ]),
            },
          },
          {
            name: 'is_daughter_card',
            columnType: 'dimension',
            businessName_cn: '是否子卡',
            description_cn: "是否子卡，区分单板与子卡；枚举及其业务含义：{true :'子卡',false:'单板'}",
            type: { type: 'boolean' },
            nullable: 'N',
            isPK: 'N',
            properties: {},
          },
          {
            name: 'port_name',
            columnType: 'dimension',
            businessName_cn: '端口名称',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {},
          },
        ],
      },
    ],
  });

  // 1. English-only Lldp/Sas must fail strict CJK matching; Bool without labels fails boolean_semantics
  const failRes = checkKnowledgeChinese(
    runKnowledge(buildData()),
    extractProviderSignatureFromCatalog(makeCatalog(), {}),
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.summary.enumValueCnChecked, 2);
  assert.equal(failRes.summary.enumValueCnMatched, 0);
  assert.equal(failRes.summary.dimensionCnChecked, 3);
  assert.equal(failRes.summary.dimensionCnMatched, 0);
  assert.equal(failRes.summary.booleanSemanticsCnChecked, 1);
  assert.equal(failRes.summary.booleanSemanticsCnMatched, 0);
  assert.equal(failRes.summary.missingCnInKnowledge, 2);

  const enumGap = failRes.errors.find(
    (e) => e.code === 'MISSING_CN_IN_KNOWLEDGE' && e.kind === 'enum_value',
  );
  assert.deepEqual(enumGap.missingValues, [
    { wire: '1', expectedCn: 'LLDP发现' },
    { wire: 'sas_disk', expectedCn: 'SAS盘' },
  ]);

  const boolGap = failRes.errors.find(
    (e) => e.code === 'MISSING_CN_IN_KNOWLEDGE' && e.kind === 'boolean_semantics',
  );
  assert.ok(boolGap);
  assert.equal(boolGap.column, 'is_daughter_card');
  assert.deepEqual(boolGap.missingTerms, ['是否子卡', '子卡', '单板']);
  assert.deepEqual(boolGap.expectedSemantics, { trueLabel: '子卡', falseLabel: '单板' });
  assert.deepEqual(boolGap.dimensions, ['ds_slot.is_daughter_card']);

  // 2. Adding Chinese variant names + dimension_description/alias resolves enum_value and boolean_semantics
  const passRes = checkKnowledgeChinese(
    runKnowledge(
      buildData({
        variantNames: { Lldp: ['Lldp', 'LLDP发现'], Sas: ['Sas', 'SAS盘'] },
        cardAliases: ['是否子卡'],
        cardText: { label: '是否子卡', summary: '区分单板与子卡（true=子卡，false=单板）' },
        portNameAlias: '端口名称',
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {}),
  );
  assert.equal(passRes.ok, true);
  assert.equal(passRes.summary.enumValueCnChecked, 2);
  assert.equal(passRes.summary.enumValueCnMatched, 2);
  assert.equal(passRes.summary.dimensionCnChecked, 3);
  assert.equal(passRes.summary.dimensionCnMatched, 2); // is_daughter_card + port_name
  assert.equal(passRes.summary.booleanSemanticsCnChecked, 1);
  assert.equal(passRes.summary.booleanSemanticsCnMatched, 1);
  assert.equal(passRes.summary.missingCnInKnowledge, 0);

  // 3. legacy_knowledge_cn_debt supports boolean_semantics and detects stale entries when resolved
  const debtRes = checkKnowledgeChinese(
    runKnowledge(
      buildData({
        variantNames: { Lldp: ['Lldp', 'LLDP发现'], Sas: ['Sas', 'SAS盘'] },
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {
      legacy_knowledge_cn_debt: {
        'T_SLOT.is_daughter_card': { kind: 'boolean_semantics', reason: 'pending bool doc' },
      },
    }),
  );
  assert.equal(debtRes.ok, true);
  assert.equal(debtRes.summary.knowledgeCnDebtActive, 1);
  assert.equal(debtRes.summary.staleEntries, 0);

  const staleDebtRes = checkKnowledgeChinese(
    runKnowledge(
      buildData({
        variantNames: { Lldp: ['Lldp', 'LLDP发现'], Sas: ['Sas', 'SAS盘'] },
        cardAliases: ['是否子卡', '子卡', '单板'],
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {
      legacy_knowledge_cn_debt: {
        'T_SLOT.is_daughter_card': { kind: 'boolean_semantics', reason: 'already fixed' },
      },
    }),
  );
  assert.equal(staleDebtRes.ok, false);
  assert.equal(staleDebtRes.summary.staleEntries, 1);
  assert.equal(staleDebtRes.errors[0].code, 'STALE_KNOWLEDGE_CN_DEBT');
  assert.equal(staleDebtRes.errors[0].reason, 'knowledge already covers source Chinese labels');
});

test('CLI check-source-link.mjs runs Rule A and Rule B on Wasm with embedded ontology.knowledge program', () => {
  const knowledgeProgram = readFileSync(join(WORKTREE_ROOT, 'ontology/src/knowledge.js'), 'utf8');
  const cliPath = join(WORKTREE_ROOT, 'scripts/check-source-link.mjs');
  const workDir = mkdtempSync(join(tmpdir(), 'source-link-knowledge-cli-'));

  try {
    const makeBuildInfo = ({ withMeasureAlias = false } = {}) => ({
      entries: {
        'ontology.knowledge': {
          program: knowledgeProgram,
          data: {
            revision: 'cli-test-v1',
            instructions: [
              ['types', []],
              [
                'field_types',
                [
                  { id: 'String', text: 'String', references: [] },
                  { id: 'Float', text: 'Float', references: [] },
                ],
              ],
              [
                'dataset',
                {
                  id: 'ds_cli',
                  source: 'T_CLI',
                  grain: ['id'],
                  clock: null,
                  kind: 'Metric',
                  scope: [],
                  references: [],
                  subjects: [],
                  roles: [],
                  description: null,
                  fields: [
                    {
                      name: 'id',
                      column: 'id',
                      type: 'String',
                      storage_type: 'String',
                      nullable: false,
                      key: true,
                      reference_ids: [],
                      roles: [],
                      time: null,
                      unit: null,
                      valid_count: null,
                    },
                    {
                      name: 'power',
                      column: 'power',
                      type: 'Float',
                      storage_type: 'Float',
                      nullable: true,
                      key: false,
                      reference_ids: [],
                      roles: [],
                      time: null,
                      unit: null,
                      valid_count: null,
                    },
                  ],
                  bindings: [],
                  domains: [],
                  samples: [
                    {
                      definition: {
                        name: 'power_stats',
                        type: 'Float',
                        mean_type: 'Float',
                        primary: 'Mean',
                        summaries: [],
                      },
                      field: 'power',
                      nullable: true,
                      names: [{ publish: 'power_avg', statistic: 'Mean' }],
                    },
                  ],
                  member_texts: [],
                  member_aliases: withMeasureAlias
                    ? [{ kind: 'Measure', id: 'power_avg', label: '设备功率' }]
                    : [],
                },
              ],
              [
                'capabilities',
                {
                  dimensions: [],
                  measures: [
                    {
                      dataset: 'ds_cli',
                      id: 'power_avg',
                      anchor_field: 'power',
                      aggregate: 'Avg',
                      computed: null,
                      observation_count: null,
                      predicate: null,
                      sampling: null,
                      statistics: null,
                    },
                  ],
                  relations: [],
                  links: [],
                },
              ],
              ['relations', { relations: [], alternatives: [] }],
            ],
          },
        },
      },
    });

    const catalogPath = join(workDir, 'catalog.json');
    const exceptionsPath = join(workDir, 'exceptions.json');
    const badWasmPath = join(workDir, 'bad.wasm');
    const goodWasmPath = join(workDir, 'good.wasm');

    writeFileSync(
      catalogPath,
      JSON.stringify({
        datasets: [
          {
            table: 'T_CLI',
            fields: [
              {
                name: 'id',
                columnType: 'dimension',
                businessName_cn: 'ID',
                type: { type: 'string' },
                nullable: 'N',
                isPK: 'Y',
                properties: {},
              },
              {
                name: 'power',
                columnType: 'measure',
                businessName_cn: '设备功率',
                type: { type: 'double' },
                nullable: 'Y',
                isPK: 'N',
                properties: {},
              },
            ],
          },
        ],
      }),
    );
    writeFileSync(exceptionsPath, JSON.stringify({}));
    writeFileSync(badWasmPath, buildTestWasm(makeBuildInfo({ withMeasureAlias: false })));
    writeFileSync(goodWasmPath, buildTestWasm(makeBuildInfo({ withMeasureAlias: true })));

    assert.equal(extractKnowledgeFromWasm(buildTestWasm({ entries: { 'ontology.knowledge': { data: { instructions: [] } } } })), null);

    const runCli = (...args) =>
      spawnSync(process.execPath, [cliPath, ...args], {
        cwd: WORKTREE_ROOT,
        encoding: 'utf8',
      });

    const reportRun = runCli(
      '--wasm',
      badWasmPath,
      '--catalog',
      catalogPath,
      '--exceptions',
      exceptionsPath,
      '--json',
      '--report-only',
    );
    assert.equal(reportRun.status, 0, reportRun.stderr);
    const report = JSON.parse(reportRun.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.summary.knowledgeChecked, true);
    assert.equal(report.summary.missingCnInKnowledge, 1);
    assert.equal(report.summary.errorsByCode.MISSING_CN_IN_KNOWLEDGE, 1);

    const failRun = runCli(
      '--wasm',
      badWasmPath,
      '--catalog',
      catalogPath,
      '--exceptions',
      exceptionsPath,
    );
    assert.equal(failRun.status, 1);
    assert.match(failRun.stdout, /Knowledge CN: measures 0\/1 \| enum values 0\/0 \| dimensions 0\/0 \| bool semantics 0\/0 \| missing 1 \| mappings 0 \| overrides 0 \| debt 0/);
    assert.match(failRun.stdout, /MISSING_CN_IN_KNOWLEDGE: 1/);

    const passRun = runCli(
      '--wasm',
      goodWasmPath,
      '--catalog',
      catalogPath,
      '--exceptions',
      exceptionsPath,
      '--json',
    );
    assert.equal(passRun.status, 0, passRun.stderr);
    const passReport = JSON.parse(passRun.stdout);
    assert.equal(passReport.ok, true);
    assert.equal(passReport.summary.measureCnMatched, 1);
    assert.equal(passReport.summary.missingCnInKnowledge, 0);

    // Term mappings resolve rewritten aliases via --term-mappings and catch UNMATCHED_TERM_MAPPING
    const mappedCatalogPath = join(workDir, 'mapped-catalog.json');
    const mappingsPath = join(workDir, 'mappings.json');
    writeFileSync(
      mappedCatalogPath,
      JSON.stringify({
        datasets: [
          {
            table: 'T_CLI',
            fields: [
              {
                name: 'id',
                columnType: 'dimension',
                businessName_cn: 'ID',
                type: { type: 'string' },
                nullable: 'N',
                isPK: 'Y',
                properties: {},
              },
              {
                name: 'power',
                columnType: 'measure',
                businessName_cn: 'CPU使用率',
                type: { type: 'double' },
                nullable: 'Y',
                isPK: 'N',
                properties: {},
              },
            ],
          },
        ],
      }),
    );
    writeFileSync(
      mappingsPath,
      JSON.stringify({
        measures: {
          'T_CLI.power': {
            catalog_cn: 'CPU使用率',
            published_cn: '设备功率',
            category: 'terminology_normalization',
            reason: 'normalized to device power',
          },
        },
      }),
    );

    const mappedPassRun = runCli(
      '--wasm',
      goodWasmPath,
      '--catalog',
      mappedCatalogPath,
      '--exceptions',
      exceptionsPath,
      '--term-mappings',
      mappingsPath,
      '--json',
    );
    assert.equal(mappedPassRun.status, 0, mappedPassRun.stderr);
    const mappedPassReport = JSON.parse(mappedPassRun.stdout);
    assert.equal(mappedPassReport.ok, true);
    assert.equal(mappedPassReport.summary.termMappingsActive, 1);
    assert.equal(mappedPassReport.summary.measureCnMatched, 1);

    const mappedFailRun = runCli(
      '--wasm',
      badWasmPath,
      '--catalog',
      mappedCatalogPath,
      '--exceptions',
      exceptionsPath,
      '--term-mappings',
      mappingsPath,
      '--json',
      '--report-only',
    );
    assert.equal(mappedFailRun.status, 0, mappedFailRun.stderr);
    const mappedFailReport = JSON.parse(mappedFailRun.stdout);
    assert.equal(mappedFailReport.ok, false);
    assert.equal(mappedFailReport.summary.unmatchedTermMappings, 1);
    assert.equal(mappedFailReport.summary.errorsByCode.UNMATCHED_TERM_MAPPING, 1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('checkKnowledgeChinese enforces strict forward enum matching, Bool polarity values, and term rewrite mappings', () => {
  const knowledgeProgram = readFileSync(join(WORKTREE_ROOT, 'ontology/src/knowledge.js'), 'utf8');
  const runKnowledge = (data) => new Function('data', knowledgeProgram)(data);

  const buildData = ({
    tianguanNames = ['Tianguan', '天关'],
    nLsasNames = ['NlSas', '近线 SAS 盘'],
    cardValueNames = { DaughterCard: ['DaughterCard', '子卡'], MainBoard: ['MainBoard', '槽位单板'] },
    cardDimAliases = ['是否子卡'],
    measureAliases = ['ONU 发送光功率'],
  } = {}) => ({
    revision: 'test-mappings-v1',
    instructions: [
      [
        'types',
        [
          {
            id: 'test::DevClass',
            name: 'test::DevClass',
            kind: 'Enum',
            inline: false,
            reverse_references: true,
            representation: null,
            arguments: [],
            field_types: [],
            variants: [
              { name: 'Tianguan', names: tianguanNames, payload: null },
              { name: 'NlSas', names: nLsasNames, payload: null },
            ],
            dependencies: [],
          },
          {
            id: 'test::SlotCardKind',
            name: 'test::SlotCardKind',
            kind: 'Enum',
            inline: false,
            reverse_references: true,
            representation: null,
            arguments: [],
            field_types: [],
            variants: [
              { name: 'DaughterCard', names: cardValueNames.DaughterCard, payload: null },
              { name: 'MainBoard', names: cardValueNames.MainBoard, payload: null },
            ],
            dependencies: [],
          },
        ],
      ],
      [
        'field_types',
        [
          { id: 'String', text: 'String', references: [] },
          { id: 'Bool', text: 'Bool', references: [] },
          { id: 'Float', text: 'Float', references: [] },
          {
            id: 'test::DevClass',
            text: 'types/test%3A%3ADevClass',
            references: ['types/test%3A%3ADevClass'],
          },
          {
            id: 'test::SlotCardKind',
            text: 'types/test%3A%3ASlotCardKind',
            references: ['types/test%3A%3ASlotCardKind'],
          },
        ],
      ],
      [
        'dataset',
        {
          id: 'ds_map',
          source: 'T_MAP',
          grain: ['id'],
          clock: null,
          kind: 'Metric',
          scope: [],
          references: [],
          subjects: [],
          roles: [],
          description: null,
          fields: [
            {
              name: 'id',
              column: 'id',
              type: 'String',
              storage_type: 'String',
              nullable: false,
              key: true,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'dev_class',
              column: 'dev_class',
              type: 'test::DevClass',
              storage_type: 'String',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'is_daughter_card',
              column: 'is_daughter_card',
              type: 'Bool',
              storage_type: 'Bool',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
            {
              name: 'tx_power',
              column: 'tx_power',
              type: 'Float',
              storage_type: 'Float',
              nullable: true,
              key: false,
              reference_ids: [],
              roles: [],
              time: null,
              unit: null,
              valid_count: null,
            },
          ],
          bindings: [],
          domains: [
            {
              id: 'dev_class',
              input: { op: 'column', input: { name: 'dev_class', nullable: true, type: 'test::DevClass' } },
              nullable: true,
              projectable: true,
              filters: ['Eq'],
              definition: { type: 'test::DevClass', wire: 'String', order: [] },
            },
            {
              id: 'is_daughter_card',
              input: { op: 'column', input: { name: 'is_daughter_card', nullable: true, type: 'Bool' } },
              nullable: true,
              projectable: true,
              filters: ['Eq', 'Ne'],
              definition: { type: 'test::SlotCardKind', wire: 'Bool', order: [] },
            },
          ],
          samples: [
            {
              definition: {
                name: 'tx_power_stats',
                type: 'Float',
                mean_type: 'Float',
                primary: 'Mean',
                summaries: [],
              },
              field: 'tx_power',
              nullable: true,
              names: [{ publish: 'tx_power_avg', statistic: 'Mean' }],
            },
          ],
          member_texts: [],
          member_aliases: [
            ...cardDimAliases.map((label) => ({ kind: 'Dimension', id: 'is_daughter_card', label })),
            ...measureAliases.map((label) => ({ kind: 'Measure', id: 'tx_power_avg', label })),
          ],
        },
      ],
      [
        'capabilities',
        {
          dimensions: [
            {
              dataset: 'ds_map',
              id: 'dev_class',
              field: 'dev_class',
              half_open: false,
              canonical_values: [
                { id: 'Tianguan', label: 'Tianguan', wires: [{ Text: 'tg' }] },
                { id: 'NlSas', label: 'NlSas', wires: [{ Text: 'nl_sas' }] },
              ],
            },
            {
              dataset: 'ds_map',
              id: 'is_daughter_card',
              field: 'is_daughter_card',
              half_open: false,
              canonical_values: [
                { id: 'DaughterCard', label: 'DaughterCard', wires: [{ Bool: true }] },
                { id: 'MainBoard', label: 'MainBoard', wires: [{ Bool: false }] },
              ],
            },
          ],
          measures: [
            {
              dataset: 'ds_map',
              id: 'tx_power_avg',
              anchor_field: 'tx_power',
              aggregate: 'Avg',
              computed: null,
              observation_count: null,
              predicate: null,
              sampling: null,
              statistics: null,
            },
          ],
          relations: [],
          links: [],
        },
      ],
      ['relations', { relations: [], alternatives: [] }],
    ],
  });

  const makeCatalog = () => ({
    datasets: [
      {
        table: 'T_MAP',
        fields: [
          {
            name: 'id',
            columnType: 'dimension',
            businessName_cn: 'ID',
            type: { type: 'string' },
            nullable: 'N',
            isPK: 'Y',
            properties: {},
          },
          {
            name: 'dev_class',
            columnType: 'dimension',
            businessName_cn: '分类',
            type: { type: 'string' },
            nullable: 'Y',
            isPK: 'N',
            properties: {
              'dte.enum.values': JSON.stringify([
                { value: 'tg', valueDesc: 'TianGuan', valueDesc_cn: '天关设备' },
                { value: 'nl_sas', valueDesc: 'NL SAS', valueDesc_cn: 'NL_SAS盘' },
              ]),
            },
          },
          {
            name: 'is_daughter_card',
            columnType: 'dimension',
            businessName_cn: '是否子卡',
            description_cn: "区分槽位单板与子卡：{true:'子卡',false:'单板'}",
            type: { type: 'boolean' },
            nullable: 'Y',
            isPK: 'N',
            properties: {},
          },
          {
            name: 'tx_power',
            columnType: 'measure',
            businessName_cn: '光模块发送光功率',
            type: { type: 'double' },
            nullable: 'Y',
            isPK: 'N',
            properties: {},
          },
        ],
      },
    ],
  });

  // 1. Short enum name "天关" must no longer satisfy "天关设备" (strict forward match only)
  const shortEnumFail = checkKnowledgeChinese(
    runKnowledge(buildData()),
    extractProviderSignatureFromCatalog(makeCatalog(), {}),
  );
  assert.equal(shortEnumFail.ok, false);
  const enumGap = shortEnumFail.errors.find(
    (e) => e.code === 'MISSING_CN_IN_KNOWLEDGE' && e.kind === 'enum_value',
  );
  assert.deepEqual(enumGap.missingValues, [
    { wire: 'tg', expectedCn: '天关设备' },
    { wire: 'nl_sas', expectedCn: 'NL_SAS盘' },
  ]);

  // 2. Swapped Bool canonical_values polarity labels must fail boolean_semantics
  const swappedBoolRes = checkKnowledgeChinese(
    runKnowledge(
      buildData({
        tianguanNames: ['Tianguan', '天关设备'],
        nLsasNames: ['NlSas', '近线 SAS 盘'],
        cardValueNames: {
          DaughterCard: ['DaughterCard', '槽位单板'],
          MainBoard: ['MainBoard', '子卡'],
        },
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {}, {
      enum_values: {
        'T_MAP.dev_class': {
          nl_sas: { catalog_cn: 'NL_SAS盘', published_cn: '近线 SAS 盘', reason: 'disambiguation' },
        },
      },
      measures: {
        'T_MAP.tx_power': {
          catalog_cn: '光模块发送光功率',
          published_cn: 'ONU 发送光功率',
          reason: 'disambiguation',
        },
      },
    }),
  );
  assert.equal(swappedBoolRes.ok, false);
  const swappedGap = swappedBoolRes.errors.find(
    (e) => e.code === 'MISSING_CN_IN_KNOWLEDGE' && e.kind === 'boolean_semantics',
  );
  assert.ok(swappedGap);
  assert.deepEqual(swappedGap.missingTerms, ['子卡', '单板']);

  // 3. Valid rewrite mappings pass across measure + enum_value + boolean_semantics
  const validMappedRes = checkKnowledgeChinese(
    runKnowledge(
      buildData({
        tianguanNames: ['Tianguan', '天关设备'],
        nLsasNames: ['NlSas', '近线 SAS 盘'],
        cardValueNames: {
          DaughterCard: ['DaughterCard', '子卡'],
          MainBoard: ['MainBoard', '槽位非子卡'],
        },
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {}, {
      measures: {
        'T_MAP.tx_power': {
          catalog_cn: '光模块发送光功率',
          published_cn: 'ONU 发送光功率',
          reason: 'disambiguation',
        },
      },
      enum_values: {
        'T_MAP.dev_class': {
          nl_sas: { catalog_cn: 'NL_SAS盘', published_cn: '近线 SAS 盘', reason: 'disambiguation' },
        },
      },
      boolean_semantics: {
        'T_MAP.is_daughter_card': {
          false: { catalog_cn: '单板', published_cn: '槽位非子卡', reason: 'disambiguation' },
        },
      },
    }),
  );
  assert.equal(validMappedRes.ok, true);
  assert.equal(validMappedRes.summary.termMappingsActive, 3);
  assert.equal(validMappedRes.summary.staleEntries, 0);

  // 4. Rejects missing published_cn (UNMATCHED), drifted catalog_cn, redundant mapping, and unused mapping
  const badMappingsRes = checkKnowledgeChinese(
    runKnowledge(
      buildData({
        tianguanNames: ['Tianguan', '天关设备'],
        nLsasNames: ['NlSas', '近线 SAS 盘'],
      }),
    ),
    extractProviderSignatureFromCatalog(makeCatalog(), {}, {
      measures: {
        'T_MAP.tx_power': {
          catalog_cn: '旧目录光功率', // drifted catalog_cn -> STALE
          published_cn: 'ONU 发送光功率',
        },
        'T_MAP.missing_col': {
          catalog_cn: '不存在',
          published_cn: '不存在',
        },
      },
      enum_values: {
        'T_MAP.dev_class': {
          tg: {
            catalog_cn: '天关设备',
            published_cn: '天关设备', // already covered raw -> STALE (redundant)
          },
          nl_sas: {
            catalog_cn: 'NL_SAS盘',
            published_cn: '未发布磁盘名', // missing from knowledge -> UNMATCHED
          },
        },
      },
    }),
  );
  assert.equal(badMappingsRes.ok, false);
  assert.equal(badMappingsRes.summary.unmatchedTermMappings, 1);
  assert.equal(badMappingsRes.summary.staleTermMappings, 3);
  assert.ok(badMappingsRes.errors.some((e) => e.code === 'UNMATCHED_TERM_MAPPING'));
  assert.ok(badMappingsRes.errors.some((e) => e.code === 'STALE_TERM_MAPPING'));
});
