import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  SOURCE_UNIT_MAP,
  checkImportAgainstContract,
  checkSourceLink,
  extractImportSignatureFromContract,
  extractImportSignatureFromWasm,
  extractProviderSignatureFromCatalog,
  mapSourceScalar,
  mapSourceUnit,
  normalizeScalar,
  normalizeUnit,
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

  const importSig = extractImportSignatureFromContract(contractJson);
  const providerSig = extractProviderSignatureFromCatalog(catalogJson, exceptionsJson);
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
  ];
  for (const [dataset, id, wire, member] of expectedMembers) {
    const dimension = contractJson.model.dimensions.find(d => d.dataset === dataset && d.id === id);
    const members = dimension.values.filter(value => value.wires.some(w => w.Text === wire));
    assert.deepEqual(members.map(value => value.id), [member], `${dataset}.${id}: ${wire}`);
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
