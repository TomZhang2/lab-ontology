import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  assertRowMatchesTypeAndCodec,
  buildAdversarialSqlite,
  createSeededRng,
  runPreservationSuite,
} from '../lib/nullability-preservation.mjs';

const catalogPath = fileURLToPath(new URL('../../icloud_model/data/source_catalog.json', import.meta.url));
const exceptionsPath = fileURLToPath(new URL('../../icloud_model/data/source_exceptions.json', import.meta.url));
const catalogJson = JSON.parse(readFileSync(catalogPath, 'utf8'));
const exceptionsJson = JSON.parse(readFileSync(exceptionsPath, 'utf8'));

function createMirrorEnumCodecs() {
  const byWire = new Map([
    [1, 'Auto'],
    [2, 'Manual'],
  ]);
  const closedEnum = Object.freeze({
    variants: Object.freeze(['Auto', 'Manual']),
    order: Object.freeze(['Auto', 'Manual']),
    decode(value) {
      if (!Number.isSafeInteger(value) || !byWire.has(value)) {
        throw new TypeError('unknown closed enum value');
      }
      return Object.freeze({ tag: byWire.get(value) });
    },
  });
  const optionalEnum = Object.freeze({
    ...closedEnum,
    decode(value) {
      return value === null ? null : closedEnum.decode(value);
    },
  });
  return { closedEnum, optionalEnum };
}

test('createSeededRng is deterministic for the same seed', () => {
  const a = createSeededRng(42);
  const b = createSeededRng(42);
  const c = createSeededRng(43);

  const seqA = Array.from({ length: 10 }, () => a());
  const seqB = Array.from({ length: 10 }, () => b());
  const seqC = Array.from({ length: 10 }, () => c());

  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
  for (const val of seqA) {
    assert.ok(val >= 0 && val < 1);
  }
});

test('buildAdversarialSqlite empty scenario creates 44 tables with 0 rows', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const stats = buildAdversarialSqlite(db, catalogJson, exceptionsJson, { scenario: 'empty' });
    assert.equal(stats.tablesCreated, 44);
    assert.equal(stats.rowsInserted, 0);

    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .all()
      .map((r) => r.name);
    assert.equal(tables.length, 44);

    for (const table of tables) {
      const countRow = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get();
      assert.equal(countRow.n, 0, `${table} should have 0 rows`);
    }
  } finally {
    db.close();
  }
});

test('buildAdversarialSqlite all-null scenario enforces non_null_overrides, nullable NULLs, and type columns', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const stats = buildAdversarialSqlite(db, catalogJson, exceptionsJson, { scenario: 'all-null', seed: 42 });
    assert.equal(stats.tablesCreated, 44);
    assert.equal(stats.rowsInserted, 88);

    const overrideKeys = Object.keys(exceptionsJson.non_null_overrides);
    assert.equal(overrideKeys.length, 1);
    assert.ok(overrideKeys.includes('T_CURRENT_ALARM.OCCURUTC'));

    for (const key of overrideKeys) {
      const [table, column] = key.split('.');
      const row = db
        .prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN "${column}" IS NULL THEN 1 ELSE 0 END) AS nulls FROM "${table}"`)
        .get();
      assert.equal(row.total, 2, `${key} should have 2 rows`);
      assert.equal(row.nulls, 0, `${key} non_null_override must have 0 NULLs`);
    }

    const expectedAllNull = [
      'T_CURRENT_ALARM.CLEARCATEGORY',
      'T_CURRENT_ALARM.COMMENT',
      'EnterpriseNetworkLTP.ipAddress',
      'EntPonElement.parentOltResId',
      'FCSwitchDevice.usedCapacityRate',
      'V_SITE.TENANT_ID',
      'EntNetworkElementView.projectId',
      'EntNetworkElementView.tenantId',
      'EntNetworkElementView.refParentSubnet',
      'T_CURRENT_ALARM.MEDN',
      'T_CURRENT_ALARM.TENANTID',
      'T_CURRENT_ALARM.STREXT13',
    ];
    for (const key of expectedAllNull) {
      const [table, column] = key.split('.');
      const row = db
        .prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN "${column}" IS NULL THEN 1 ELSE 0 END) AS nulls FROM "${table}"`)
        .get();
      assert.equal(row.total, 2, `${key} should have 2 rows`);
      assert.equal(row.nulls, 2, `${key} nullable column must be all NULL in all-null scenario`);
    }

    for (const [table, column] of [
      ['EntTerminalElement', 'type'],
      ['PhysicalServerMemory', 'type'],
      ['SYS_Fan', 'type'],
    ]) {
      const rows = db.prepare(`SELECT "${column}" AS type_val FROM "${table}"`).all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].type_val, null);
      assert.equal(rows[1].type_val, null);
    }
  } finally {
    db.close();
  }
});

test('buildAdversarialSqlite mixed scenario is deterministic for the same seed and emits valid typed/enum values', () => {
  const db1 = new DatabaseSync(':memory:');
  const db2 = new DatabaseSync(':memory:');
  try {
    const s1 = buildAdversarialSqlite(db1, catalogJson, exceptionsJson, {
      scenario: 'mixed',
      seed: 123,
      rowsPerTable: 6,
    });
    const s2 = buildAdversarialSqlite(db2, catalogJson, exceptionsJson, {
      scenario: 'mixed',
      seed: 123,
      rowsPerTable: 6,
    });
    assert.deepEqual(s1, s2);
    assert.equal(s1.tablesCreated, 44);
    assert.equal(s1.rowsInserted, 44 * 6);

    for (const dataset of catalogJson.datasets) {
      const r1 = db1.prepare(`SELECT * FROM "${dataset.table}"`).all();
      const r2 = db2.prepare(`SELECT * FROM "${dataset.table}"`).all();
      assert.deepEqual(r1, r2, `${dataset.table} must match across identical seeds`);
    }

    const alarmRows = db1.prepare(`SELECT "CLEARCATEGORY", "SEVERITY" FROM "T_CURRENT_ALARM"`).all();
    assert.equal(alarmRows[0].CLEARCATEGORY, null, 'row 0 should deterministically inject NULL for nullable column');
    const nonNullSeverities = alarmRows.map((r) => r.SEVERITY).filter((v) => v !== null);
    assert.ok(nonNullSeverities.length > 0, 'mixed scenario should generate non-null SEVERITY rows');
    for (const severity of nonNullSeverities) {
      assert.ok([1, 2, 3, 4].includes(severity), `unexpected SEVERITY wire value: ${severity}`);
    }

    const kpiRows = db1.prepare(`SELECT "ts", "resId" FROM "DeviceOnlineKPI"`).all();
    assert.match(kpiRows[0].ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(kpiRows[0].resId, 'id-0');
    assert.equal(kpiRows[1].resId, 'id-1');
    assert.equal(kpiRows[2].resId, 'orphan-99');

    const tzRows = db1.prepare(`SELECT "timeZone" FROM "EntNetworkElementView"`).all();
    for (const tz of tzRows.map((r) => r.timeZone).filter((v) => v !== null)) {
      assert.ok(tz === 'UTC' || tz === 'Asia/Shanghai', `unexpected timeZone value: ${tz}`);
    }
    const regexpCheck = db1.prepare(`SELECT ('10.0.0.1' REGEXP '^[0-9]+\\.') AS matched, (NULL REGEXP 'a') AS null_res`).get();
    assert.equal(regexpCheck.matched, 1);
    assert.equal(regexpCheck.null_res, null);
  } finally {
    db1.close();
    db2.close();
  }
});

test('assertRowMatchesTypeAndCodec catches non-Option closed enum null, scalar null, and allows Option-wrapped values', () => {
  const { closedEnum, optionalEnum } = createMirrorEnumCodecs();

  const nonOptionEnumFail = assertRowMatchesTypeAndCodec(
    { clear_category: null },
    { clear_category: { kind: 'enum', name: 'ClearCategory', codec: closedEnum } },
    { property: 'P1' },
  );
  assert.deepEqual(
    nonOptionEnumFail.map((v) => v.code),
    ['NULL_IN_NON_OPTION_COLUMN', 'CODEC_DECODE_THREW'],
  );

  const scalarNullFail = assertRowMatchesTypeAndCodec(
    { comment: null },
    { comment: { kind: 'scalar', name: 'String' } },
    { property: 'P1' },
  );
  assert.deepEqual(
    scalarNullFail.map((v) => v.code),
    ['NULL_IN_NON_OPTION_COLUMN'],
  );

  const optionWrappedFieldTypes = {
    clear_category: {
      kind: 'option',
      inner: { kind: 'enum', name: 'ClearCategory', codec: closedEnum },
      codec: optionalEnum,
    },
  };
  assert.deepEqual(assertRowMatchesTypeAndCodec({ clear_category: null }, optionWrappedFieldTypes), []);
  assert.deepEqual(assertRowMatchesTypeAndCodec({ clear_category: 1 }, optionWrappedFieldTypes), []);

  const invalidWire = assertRowMatchesTypeAndCodec({ clear_category: 999 }, optionWrappedFieldTypes);
  assert.deepEqual(
    invalidWire.map((v) => v.code),
    ['CODEC_DECODE_THREW'],
  );
});

function createMiniCatalog() {
  return {
    datasets: [
      {
        name: 'T_CURRENT_ALARM',
        table: 'T_CURRENT_ALARM',
        fields: [
          { name: 'MEDN', type: { type: 'string' }, nullable: 'Y', isPK: 'Y' },
          {
            name: 'CLEARCATEGORY',
            type: { type: 'integer' },
            nullable: 'Y',
            isPK: 'N',
            'dte.enum.values': '[{"value":1,"valueDesc":"Auto"},{"value":2,"valueDesc":"Manual"}]',
          },
          { name: 'refNeId', type: { type: 'string' }, nullable: 'Y', isPK: 'N' },
        ],
      },
      {
        name: 'EntNetworkElementView',
        table: 'EntNetworkElementView',
        fields: [
          { name: 'id', type: { type: 'string' }, nullable: 'N', isPK: 'Y' },
          { name: 'name', type: { type: 'string' }, nullable: 'N', isPK: 'N' },
        ],
      },
    ],
  };
}

function createMiniExceptions() {
  return {
    non_null_overrides: {
      'T_CURRENT_ALARM.MEDN': { reason: 'NOT NULL override' },
    },
  };
}

function createMockHost({ wrapClearCategoryOption, countReturnsZeroOnEmpty, useInnerJoin }) {
  const { closedEnum, optionalEnum } = createMirrorEnumCodecs();
  const clearCategoryType = wrapClearCategoryOption
    ? { kind: 'option', inner: { kind: 'enum', name: 'ClearCategory', codec: closedEnum }, codec: optionalEnum }
    : { kind: 'enum', name: 'ClearCategory', codec: closedEnum };

  const alarmDataset = {
    id: 'current_alarm',
    table: 'T_CURRENT_ALARM',
    members: {
      medn: { id: 'medn', kind: 'dimension', projectable: true, type: { kind: 'scalar', name: 'String' } },
      clear_category: { id: 'clear_category', kind: 'dimension', projectable: true, type: clearCategoryType },
      alarm_count: { id: 'alarm_count', kind: 'measure', type: { kind: 'scalar', name: 'Int' } },
      clear_category_avg: {
        id: 'clear_category_avg',
        kind: 'measure',
        type: { kind: 'option', inner: { kind: 'scalar', name: 'Float' } },
      },
    },
  };

  const deviceDataset = {
    id: 'network_device',
    table: 'EntNetworkElementView',
    members: {
      id: { id: 'id', kind: 'dimension', projectable: true, type: { kind: 'scalar', name: 'String' } },
      device_name: { id: 'device_name', kind: 'dimension', projectable: true, type: { kind: 'scalar', name: 'String' } },
    },
  };

  const relation = {
    id: 'alarm_on_network_device',
    symbol: 'ic::relations::alarm_on_network_device',
    from: 'current_alarm',
    to: 'network_device',
    from_table: 'T_CURRENT_ALARM',
    from_column: 'refNeId',
    fromCardinality: 'Many0',
    toCardinality: 'Optional',
  };

  return {
    contract: {
      relations: [relation],
    },
    model: {
      contractId: 'mock-contract',
      datasets: {
        [alarmDataset.id]: alarmDataset,
        [deviceDataset.id]: deviceDataset,
      },
      relations: {
        [relation.symbol]: relation,
      },
      check_type(intent) {
        const connectStep = intent.steps.find((s) => s.kind === 'connect');
        if (connectStep) {
          const sql = useInnerJoin
            ? `SELECT a."MEDN" AS left_key, b."name" AS right_val FROM "T_CURRENT_ALARM" a INNER JOIN "EntNetworkElementView" b ON a."refNeId" = b."id" LIMIT 10`
            : `SELECT a."MEDN" AS left_key, b."name" AS right_val FROM "T_CURRENT_ALARM" a LEFT JOIN "EntNetworkElementView" b ON a."refNeId" = b."id" LIMIT 10`;
          return {
            receipt: 'ok',
            element: {
              fields: {
                left_key: { kind: 'scalar', name: 'String' },
                right_val: useInnerJoin
                  ? { kind: 'scalar', name: 'String' }
                  : { kind: 'option', inner: { kind: 'scalar', name: 'String' } },
              },
            },
            plan: { checked: { sql } },
          };
        }

        const projectStep = intent.steps.find((s) => s.kind === 'project');
        const member = projectStep.value.fields.value.member;
        const table = intent.nodes[0].dataset.table;
        if (member.id === 'medn') {
          return {
            receipt: 'ok',
            element: { fields: { value: member.type } },
            plan: { checked: { sql: `SELECT "MEDN" AS value FROM "${table}" LIMIT 10` } },
          };
        }
        if (member.id === 'clear_category') {
          return {
            receipt: 'ok',
            element: { fields: { value: clearCategoryType } },
            plan: { checked: { sql: `SELECT "CLEARCATEGORY" AS value FROM "${table}" LIMIT 10` } },
          };
        }
        if (member.id === 'id') {
          return {
            receipt: 'ok',
            element: { fields: { value: member.type } },
            plan: { checked: { sql: `SELECT "id" AS value FROM "${table}" LIMIT 10` } },
          };
        }
        if (member.id === 'device_name') {
          return {
            receipt: 'ok',
            element: { fields: { value: member.type } },
            plan: { checked: { sql: `SELECT "name" AS value FROM "${table}" LIMIT 10` } },
          };
        }
        if (member.id === 'alarm_count') {
          const sql = countReturnsZeroOnEmpty
            ? `SELECT COUNT(*) AS value FROM "${table}"`
            : `SELECT CASE WHEN COUNT(*) = 0 THEN NULL ELSE COUNT(*) END AS value FROM "${table}"`;
          return {
            receipt: 'ok',
            element: { fields: { value: { kind: 'scalar', name: 'Int' } } },
            plan: { checked: { sql } },
          };
        }
        if (member.id === 'clear_category_avg') {
          return {
            receipt: 'ok',
            element: { fields: { value: { kind: 'option', inner: { kind: 'scalar', name: 'Float' } } } },
            plan: { checked: { sql: `SELECT AVG("CLEARCATEGORY") AS value FROM "${table}"` } },
          };
        }
        throw new Error(`Unexpected member: ${member.id}`);
      },
    },
    bind(plan) {
      return { sql: plan.checked.sql, bindings: [] };
    },
  };
}

test('runPreservationSuite passes P1, P2, and P3 when Option wrappers, empty counts, and LEFT JOIN are preserved', () => {
  const host = createMockHost({
    wrapClearCategoryOption: true,
    countReturnsZeroOnEmpty: true,
    useInnerJoin: false,
  });
  const result = runPreservationSuite({
    host,
    catalogJson: createMiniCatalog(),
    exceptionsJson: createMiniExceptions(),
    seed: 42,
  });

  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2));
  assert.deepEqual(result.violations, []);
  assert.ok(result.checkedQueries > 0);
});

test('runPreservationSuite catches P1 missing Option wrapper, P2 empty count failure, and P3 INNER JOIN row loss', () => {
  const host = createMockHost({
    wrapClearCategoryOption: false,
    countReturnsZeroOnEmpty: false,
    useInnerJoin: true,
  });
  const result = runPreservationSuite({
    host,
    catalogJson: createMiniCatalog(),
    exceptionsJson: createMiniExceptions(),
    seed: 42,
  });

  assert.equal(result.ok, false);
  const codes = new Set(result.violations.map((v) => v.code));
  assert.ok(codes.has('NULL_IN_NON_OPTION_COLUMN'), 'P1/P2 should catch null in non-option column');
  assert.ok(codes.has('CODEC_DECODE_THREW'), 'P1 should catch closed enum codec.decode(null) throwing');
  assert.ok(codes.has('EMPTY_COUNT_NOT_ZERO'), 'P2 should catch non-zero/null count on empty table');
  assert.ok(codes.has('NULLABLE_FK_DROPPED_ROWS'), 'P3 should catch INNER JOIN dropping source rows');
  assert.ok(codes.has('NULLABLE_JOIN_TARGET_NOT_OPTION'), 'P3 should catch non-option target column on nullable FK join');
});

test('runPreservationSuite gracefully handles hosts without relation FK metadata or connect capability', () => {
  const host = createMockHost({
    wrapClearCategoryOption: true,
    countReturnsZeroOnEmpty: true,
    useInnerJoin: false,
  });
  host.contract = {
    relations: [
      {
        id: 'alarm_on_network_device',
        symbol: 'ic::relations::alarm_on_network_device',
        from: 'current_alarm',
        to: 'network_device',
        fromCardinality: 'Many0',
        toCardinality: 'Optional',
      },
    ],
  };
  delete host.model.relations['ic::relations::alarm_on_network_device'].from_column;
  delete host.model.relations['ic::relations::alarm_on_network_device'].from_table;

  const result = runPreservationSuite({
    host,
    catalogJson: createMiniCatalog(),
    exceptionsJson: createMiniExceptions(),
    seed: 42,
  });
  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2));
});

test('runPreservationSuite respects contract projectable/orderable flags and handles multirow Latest measures', () => {
  const host = createMockHost({
    wrapClearCategoryOption: true,
    countReturnsZeroOnEmpty: true,
    useInnerJoin: false,
  });
  const alarm = host.model.datasets.current_alarm;
  // Simulate dari-model omitting projectable/orderable on host.model while host.contract has them
  delete alarm.members.clear_category.projectable;
  alarm.members.hidden_scope = {
    id: 'hidden_scope',
    kind: 'dimension',
    type: { kind: 'option', inner: { kind: 'scalar', name: 'String' } },
  };
  alarm.members.clear_category_latest = {
    id: 'clear_category_latest',
    kind: 'measure',
    type: { kind: 'option', inner: { kind: 'scalar', name: 'Int' } },
  };

  host.contract = {
    ...host.contract,
    datasets: [
      {
        id: 'current_alarm',
        members: [
          { id: 'medn', kind: 'dimension', projectable: true, orderable: true },
          { id: 'clear_category', kind: 'dimension', projectable: true, orderable: false },
          { id: 'hidden_scope', kind: 'dimension', projectable: false, orderable: false },
          { id: 'alarm_count', kind: 'measure', projectable: true, orderable: true },
          { id: 'clear_category_avg', kind: 'measure', projectable: true, orderable: true },
          { id: 'clear_category_latest', kind: 'measure', projectable: true, orderable: true },
        ],
      },
      {
        id: 'network_device',
        members: [
          { id: 'id', kind: 'dimension', projectable: true, orderable: true },
          { id: 'device_name', kind: 'dimension', projectable: true, orderable: true },
        ],
      },
    ],
  };

  const baseCheckType = host.model.check_type;
  host.model.check_type = (intent, encoded) => {
    const connectStep = intent.steps.find((s) => s.kind === 'connect');
    if (connectStep) return baseCheckType(intent, encoded);
    const projectStep = intent.steps.find((s) => s.kind === 'project');
    const member = projectStep.value.fields.value.member;
    assert.notEqual(member.id, 'hidden_scope', 'projectable=false member from host.contract must be skipped');

    if (member.kind === 'dimension') {
      const orderStep = intent.steps.find((s) => s.kind === 'order_by');
      assert.ok(orderStep, `P1 dimension ${member.id} must include order_by`);
      if (member.id === 'clear_category') {
        assert.equal(orderStep.terms[0].value.kind, 'member');
        assert.equal(orderStep.terms[0].value.member.id, 'medn');
      }
    }
    if (member.id === 'clear_category_latest') {
      const hasOrder = intent.steps.some((s) => s.kind === 'order_by');
      if (!hasOrder) {
        throw new Error('multirow query requires final order_by and take (1..500)');
      }
      return {
        receipt: 'ok',
        element: { fields: { value: { kind: 'option', inner: { kind: 'scalar', name: 'Int' } } } },
        plan: { checked: { sql: 'SELECT "CLEARCATEGORY" AS value FROM "T_CURRENT_ALARM" LIMIT 10' } },
      };
    }
    return baseCheckType(intent, encoded);
  };

  const result = runPreservationSuite({
    host,
    catalogJson: createMiniCatalog(),
    exceptionsJson: createMiniExceptions(),
    seed: 42,
  });
  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2));
  assert.ok(result.checkedByProperty.P1 > 0);
  assert.ok(result.checkedByProperty.P2 > 0);
});

function createContractCheckedHost({
  contractMember,
  transformColumn,
  fieldType = { kind: 'scalar', name: 'String' },
}) {
  const host = createMockHost({
    wrapClearCategoryOption: true,
    countReturnsZeroOnEmpty: true,
    useInnerJoin: false,
  });
  host.contract = {
    ...host.contract,
    datasets: [
      {
        id: 'current_alarm',
        members: [
          {
            id: 'medn',
            kind: 'dimension',
            projectable: true,
            orderable: true,
            ...contractMember,
          },
          {
            id: 'clear_category',
            kind: 'dimension',
            projectable: true,
            orderable: false,
            storage: 'Int',
            logical: 'ClearCategory',
            nullable: true,
          },
        ],
      },
      {
        id: 'network_device',
        members: [
          { id: 'id', kind: 'dimension', projectable: true, orderable: true, storage: 'String', logical: 'String', nullable: false },
          { id: 'device_name', kind: 'dimension', projectable: true, orderable: true, storage: 'String', logical: 'String', nullable: false },
        ],
      },
    ],
  };

  const baseCheckType = host.model.check_type;
  host.model.check_type = (intent, encoded) => {
    const connectStep = intent.steps.find((s) => s.kind === 'connect');
    if (connectStep) return baseCheckType(intent, encoded);
    const projectStep = intent.steps.find((s) => s.kind === 'project');
    const member = projectStep.value.fields.value.member;
    const base = baseCheckType(intent, encoded);
    if (member.id === 'medn') {
      return {
        ...base,
        element: { fields: { value: fieldType } },
        plan: {
          checked: {
            ...base.plan.checked,
            ...(transformColumn ? { columns: [transformColumn] } : {}),
          },
        },
      };
    }
    if (member.id === 'clear_category') {
      return {
        ...base,
        plan: {
          checked: {
            ...base.plan.checked,
            columns: [{ name: 'value', type: 'Int', logical: 'ClearCategory', nullable: true }],
          },
        },
      };
    }
    if (member.id === 'id' || member.id === 'device_name') {
      return {
        ...base,
        plan: {
          checked: {
            ...base.plan.checked,
            columns: [{ name: 'value', type: 'String', logical: 'String', nullable: false }],
          },
        },
      };
    }
    return base;
  };
  return host;
}

test('runPreservationSuite passes when Contract and Transform match on storage, logical, and nullable', () => {
  const host = createContractCheckedHost({
    contractMember: { storage: 'String', logical: 'DateTimeUtc', nullable: false },
    transformColumn: { name: 'value', type: 'String', logical: 'DateTimeUtc', nullable: false },
  });
  const result = runPreservationSuite({
    host,
    catalogJson: createMiniCatalog(),
    exceptionsJson: createMiniExceptions(),
    seed: 42,
  });
  assert.equal(result.ok, true, JSON.stringify(result.violations, null, 2));
  assert.deepEqual(result.violations, []);
});

test('runPreservationSuite catches CONTRACT_TRANSFORM_MISMATCH on nullable, storage, logical, and fallback option mismatch', () => {
  const cases = [
    {
      label: 'nullable mismatch in plan.checked.columns',
      host: createContractCheckedHost({
        contractMember: { storage: 'String', logical: 'DateTimeUtc', nullable: false },
        transformColumn: { name: 'value', type: 'String', logical: 'DateTimeUtc', nullable: true },
      }),
    },
    {
      label: 'storage mismatch in plan.checked.columns',
      host: createContractCheckedHost({
        contractMember: { storage: 'String', logical: 'DateTimeUtc', nullable: false },
        transformColumn: { name: 'value', type: 'Int', logical: 'DateTimeUtc', nullable: false },
      }),
    },
    {
      label: 'logical mismatch in plan.checked.columns',
      host: createContractCheckedHost({
        contractMember: { storage: 'String', logical: 'DateTimeUtc', nullable: false },
        transformColumn: { name: 'value', type: 'String', logical: 'String', nullable: false },
      }),
    },
    {
      label: 'nullable mismatch via fieldTypes fallback when plan.checked.columns is absent',
      host: createContractCheckedHost({
        contractMember: { storage: 'String', logical: 'DateTimeUtc', nullable: false },
        transformColumn: null,
        fieldType: { kind: 'option', inner: { kind: 'scalar', name: 'String' } },
      }),
    },
  ];

  for (const { label, host } of cases) {
    const result = runPreservationSuite({
      host,
      catalogJson: createMiniCatalog(),
      exceptionsJson: createMiniExceptions(),
      seed: 42,
    });
    assert.equal(result.ok, false, `${label}: expected violation`);
    const mismatch = result.violations.find((v) => v.code === 'CONTRACT_TRANSFORM_MISMATCH');
    assert.ok(mismatch, `${label}: expected CONTRACT_TRANSFORM_MISMATCH`);
    assert.equal(mismatch.property, 'P1');
    assert.equal(mismatch.dataset, 'current_alarm');
    assert.equal(mismatch.member, 'medn');
  }
});
