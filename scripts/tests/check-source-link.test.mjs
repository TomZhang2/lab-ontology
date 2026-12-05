import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  checkImportAgainstContract,
  checkSourceLink,
  extractImportSignatureFromContract,
  extractImportSignatureFromWasm,
  extractProviderSignatureFromCatalog,
  mapSourceScalar,
  normalizeScalar,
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
                  { name: 'status', column: 'operStatus', storage_type: 'std::prelude::Int', nullable: false },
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
            { name: 'status', column: 'operStatus', scalar: 'Int', nullable: false },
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
  driftedContract.datasets[1].table = 'T_SITE_ALT';
  const drift = checkImportAgainstContract(wasmSig, driftedContract);
  assert.equal(drift.length, 3);
  assert.ok(drift.every((d) => d.code === 'WASM_CONTRACT_DRIFT'));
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
  assert.equal(parsed.summary.nullableFkOneCardinality, 0);
  assert.equal(parsed.summary.missingEnumWires, 0);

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
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
