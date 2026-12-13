/**
 * Issue #211 对外语义澄清验收脚本：
 * 1. 版本三字段（version / ne_os_version / ne_patch_version | hot_patch_version）区分及「设备软件版本」唯一命中。
 * 2. server_device.service_start_time 发布为 UTC EpochMillis，含 classic L797 毫秒半开窗 SQLite 实跑对照。
 * 3. 电源三源（network_slot / server_psu / source_SYS_PowerSupply）故障 vs 异常说明与枚举不变量。
 * 4. 硬盘双源（source_PhysicalServerDisk / source_SYS_StorageDisk）description 互指与同刻度说明（无 DiskBase）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { withKnowledgeRunner } from '../../ontology/tools/knowledge-runner.mjs';

const artifact = process.argv[2] ?? 'dist/ic-model.wasm';
const runner = process.env.TELORA_RUN_BIN || undefined;

const module = new WebAssembly.Module(readFileSync(artifact));
const sections = WebAssembly.Module.customSections(module, 'telora.build.information');
assert.equal(sections.length, 1, 'Expected telora.build.information custom section');
const publication = JSON.parse(new TextDecoder().decode(sections[0])).entries['ontology.knowledge'];
const { graph, vocabulary } = new Function('data', publication.program)(publication.data);

const facts = new Map([...graph.facts, ...graph.relations].map((f) => [f.key, f.value]));
const vocabByKey = new Map(vocabulary.map((v) => [v.key, v]));

const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
const entryTexts = (v) => [v.name, ...(v.aliases ?? [])].filter(Boolean);

// 1. 版本三字段区分
const versionDatasets = [
  { dataset: 'pon_device', patchDim: 'ne_patch_version' },
  { dataset: 'pon_olt_role', patchDim: 'ne_patch_version' },
  { dataset: 'pon_onu_role', patchDim: 'ne_patch_version' },
  { dataset: 'network_device', patchDim: 'ne_patch_version' },
  { dataset: 'storage_device', patchDim: 'hot_patch_version' },
  { dataset: 'source_FCSwitchDevice', patchDim: 'hot_patch_version' },
];

for (const { dataset, patchDim } of versionDatasets) {
  const ds = facts.get(`datasets/${dataset}`);
  assert.ok(ds, `Missing dataset ${dataset}`);
  for (const dimId of ['version', 'ne_os_version', patchDim]) {
    const dim = ds.dimensions[dimId];
    assert.ok(dim, `${dataset}: missing dimension ${dimId}`);
    assert.ok(Array.isArray(dim.names) && dim.names.length > 0, `${dataset}.${dimId}: missing Chinese names`);
    assert.ok(typeof dim.doc === 'string' && dim.doc.length > 0, `${dataset}.${dimId}: missing doc`);
    const vocab = vocabByKey.get(`datasets/${dataset}#dimensions/${dimId}`);
    assert.ok(vocab && vocab.aliases.length > 0, `${dataset}.${dimId}: missing vocab aliases`);
  }
  assert.ok(ds.dimensions.version.names.includes('设备软件版本'), `${dataset}.version must include 设备软件版本`);
  assert.ok(
    ds.dimensions.ne_os_version.names.includes('网元 OS 软件版本'),
    `${dataset}.ne_os_version must include 网元 OS 软件版本`,
  );
  assert.ok(!ds.dimensions.ne_os_version.doc.includes('设备软件版本'), `${dataset}.ne_os_version.doc must not contain 设备软件版本`);
  assert.ok(!ds.dimensions[patchDim].doc.includes('设备软件版本'), `${dataset}.${patchDim}.doc must not contain 设备软件版本`);
}

const softwareVersionHits = vocabulary
  .filter((v) => v.kind === 'Dimension' && entryTexts(v).some((t) => norm(t).includes(norm('设备软件版本'))))
  .map((v) => v.key)
  .sort();
assert.deepEqual(
  softwareVersionHits,
  versionDatasets.map(({ dataset }) => `datasets/${dataset}#dimensions/version`).sort(),
  'Search for 设备软件版本 must hit only version dimensions across the 6 datasets',
);

// 2. service_start_time EpochMillis 发布与 classic L797 SQLite 对照
const serverDs = facts.get('datasets/server_device');
assert.equal(serverDs.fields.service_start_time.type, 'types/ontology%2Fscalars%3A%3AEpochMillis');
assert.deepEqual(serverDs.fields.service_start_time.time, { encoding: 'EpochMillis', semantics: 'Utc' });
assert.deepEqual(serverDs.dimensions.service_start_time.input_kinds, ['EpochMillis']);
assert.ok(serverDs.dimensions.service_start_time.names.includes('服务启动时间'));
assert.ok(serverDs.dimensions.service_start_time.doc.includes('毫秒'));
assert.ok(serverDs.dimensions.service_start_time.doc.includes('不等于设备投入使用时间'));

// 3. 电源三源说明与枚举不变量
for (const dsId of ['network_slot', 'server_psu', 'source_SYS_PowerSupply']) {
  const ds = facts.get(`datasets/${dsId}`);
  assert.ok(ds.doc && ds.doc.length > 0, `${dsId}: missing dataset description`);
  assert.ok(ds.doc.includes('Fault（2）') && ds.doc.includes('Unknown（0）') && ds.doc.includes('Normal（1）'));
  const healthDim = ds.dimensions.unified_health_status;
  assert.ok(healthDim.doc && healthDim.doc.includes('Offline=8') && healthDim.doc.includes('不在 Fault 内'));
  const faultMember = healthDim.canonical_values.find((v) => v.id === 'Fault');
  const offlineMember = healthDim.canonical_values.find((v) => v.id === 'Offline');
  assert.deepEqual(faultMember?.wires, [{ Int: 2 }], `${dsId}: Fault wire must stay 2`);
  assert.deepEqual(offlineMember?.wires, [{ Int: 8 }], `${dsId}: Offline wire must stay 8`);
}
assert.ok(facts.get('datasets/network_slot').doc.includes('ic::SERVER_POWER_SUPPLY'));
assert.ok(facts.get('datasets/network_slot').doc.includes('ic::STORAGE_POWER_SUPPLY'));
assert.ok(facts.get('datasets/network_slot').dimensions.unified_health_status.doc.includes('running_status'));
assert.ok(facts.get('datasets/server_psu').doc.includes('ic::NETWORK_SLOT'));
assert.ok(facts.get('datasets/server_psu').doc.includes('ic::STORAGE_POWER_SUPPLY'));
assert.ok(facts.get('datasets/server_psu').dimensions.server_psu_health.doc.includes('Other'));
const psuFaultWires = facts
  .get('datasets/server_psu')
  .dimensions.server_psu_health.canonical_values.find((v) => v.id === 'Fault')?.wires;
assert.deepEqual(psuFaultWires, [{ Int: 2 }, { Int: 7 }], 'server_psu_health.Fault must not absorb Offline=8');
assert.ok(facts.get('datasets/source_SYS_PowerSupply').doc.includes('running_status'));
assert.ok(facts.get('datasets/source_SYS_PowerSupply').dimensions.running_status.doc.includes('28'));

// 4. 硬盘双源互指（无 DiskBase）
const serverDiskDs = facts.get('datasets/source_PhysicalServerDisk');
const storageDiskDs = facts.get('datasets/source_SYS_StorageDisk');
assert.ok(serverDiskDs.doc.includes('ic::STORAGE_DISK'));
assert.ok(serverDiskDs.doc.includes('capacity') && serverDiskDs.doc.includes('total_capacity_mb') && serverDiskDs.doc.includes('MB'));
assert.ok(storageDiskDs.doc.includes('ic::SERVER_DISK'));
assert.ok(storageDiskDs.doc.includes('total_capacity_mb') && storageDiskDs.doc.includes('capacity') && storageDiskDs.doc.includes('MB'));
assert.equal(facts.get('datasets/DiskBase'), undefined);
assert.ok(!facts.has('unions/ic::DiskBase::ALL'));

// 5. Classic L797 等价半开毫秒窗 transform + SQLite 实跑
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE PhysicalServerView (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    classification TEXT,
    serviceStartTime INTEGER,
    refParentSubnet TEXT,
    projectId TEXT
  );
  CREATE TABLE V_SITE (
    SITE_ID TEXT PRIMARY KEY,
    NAME TEXT,
    CREATE_TIME INTEGER
  );
  INSERT INTO V_SITE VALUES
    ('site-before', 'SiteBefore', 1700000000000),
    ('site-hit-start', 'SiteHitStart', 1700000000000),
    ('site-hit-mid', 'SiteHitMid', 1700000000000),
    ('site-after-end', 'SiteAfterEnd', 1700000000000),
    ('site-other-class', 'SiteOtherClass', 1700000000000);
  INSERT INTO PhysicalServerView VALUES
    ('s0', 'srv-before', 'ne.category.server.enclosure', 1718467199999, 'site-before', NULL),
    ('s1', 'srv-hit-start', 'ne.category.server.enclosure', 1718467200000, 'site-hit-start', NULL),
    ('s2', 'srv-hit-mid', 'ne.category.server.enclosure', 1718467200500, NULL, 'site-hit-mid'),
    ('s3', 'srv-after-end', 'ne.category.server.enclosure', 1718467201000, 'site-after-end', NULL),
    ('s4', 'srv-null', 'ne.category.server.enclosure', NULL, 'site-before', NULL),
    ('s5', 'srv-rack', 'ne.category.server.rack', 1718467200500, 'site-other-class', NULL);
`);

try {
  await withKnowledgeRunner(artifact, async (_info, request) => {
    const startMs = Date.parse('2024-06-15T16:00:00.000Z');
    const endMs = Date.parse('2024-06-15T16:00:01.000Z');
    assert.equal(startMs, 1718467200000);
    assert.equal(endMs, 1718467201000);

    const res = await request('ontology/model', {
      method: 'transform',
      input: {
        intent: {
          source: {
            kind: 'scan',
            root: 'd',
            nodes: [
              { id: 'd', dataset: 'ic::SERVER_DEVICE' },
              { id: 's', dataset: 'ic::SITE' },
            ],
          },
          steps: [
            {
              id: 'c',
              kind: 'connect',
              body: { relation: 'ic::SERVER_LOCATED_AT_SITE', from: 'd', to: 's' },
            },
            {
              id: 'f_class',
              kind: 'filter',
              body: {
                kind: 'call',
                name: 'unwrap_or',
                args: [
                  {
                    kind: 'mapped_comparison',
                    value: { kind: 'member', node: 'd', member: 'server_class' },
                    logical: 'types/icloud_model%2Ftyped%2Fserver%3A%3AServerClass',
                    member: 'Enclosure',
                    op: 'Eq',
                  },
                  { kind: 'parameter', index: 0, input_type: 'Bool', nullable: false, logical: null, literal_false: true },
                ],
              },
            },
            {
              id: 'f_time_start',
              kind: 'filter',
              body: {
                kind: 'call',
                name: 'unwrap_or',
                args: [
                  {
                    kind: 'binary',
                    op: '>=',
                    left: { kind: 'member', node: 'd', member: 'service_start_time' },
                    right: {
                      kind: 'parameter',
                      index: 1,
                      input_type: 'EpochMillis',
                      nullable: false,
                      logical: 'types/ontology%2Fscalars%3A%3AEpochMillis',
                    },
                  },
                  { kind: 'parameter', index: 2, input_type: 'Bool', nullable: false, logical: null, literal_false: true },
                ],
              },
            },
            {
              id: 'f_time_end',
              kind: 'filter',
              body: {
                kind: 'call',
                name: 'unwrap_or',
                args: [
                  {
                    kind: 'binary',
                    op: '<',
                    left: { kind: 'member', node: 'd', member: 'service_start_time' },
                    right: {
                      kind: 'parameter',
                      index: 3,
                      input_type: 'EpochMillis',
                      nullable: false,
                      logical: 'types/ontology%2Fscalars%3A%3AEpochMillis',
                    },
                  },
                  { kind: 'parameter', index: 4, input_type: 'Bool', nullable: false, logical: null, literal_false: true },
                ],
              },
            },
            {
              id: 'p',
              kind: 'project',
              body: {
                kind: 'record',
                fields: [
                  { name: 's_site_id', value: { kind: 'member', node: 's', member: 'site_id' } },
                  { name: 's_site_name', value: { kind: 'member', node: 's', member: 'site_name' } },
                  { name: 'd_service_start_time', value: { kind: 'member', node: 'd', member: 'service_start_time' } },
                ],
              },
            },
            {
              id: 'o',
              kind: 'order_by',
              body: { terms: [{ direction: 'Asc', value: { kind: 'output', name: 's_site_id' } }] },
            },
            { id: 't', kind: 'take', body: { count: 50 } },
          ],
        },
      },
    });
    const sql = res?.sql ?? '';
    assert.ok(sql.length > 0, `Expected non-empty SQL in response ${JSON.stringify(res)}`);
    assert.equal(res.columns.find((c) => c.name === 'd_service_start_time')?.type, 'EpochMillis');
    const args = [{ __dari_1: startMs, __dari_3: endMs }, ...(res.bindings ?? [])];
    const rows = db.prepare(sql).all(...args);
    assert.deepEqual(
      rows.map((r) => ({ id: r.s_site_id, name: r.s_site_name, ms: r.d_service_start_time })),
      [
        { id: 'site-hit-mid', name: 'SiteHitMid', ms: 1718467200500 },
        { id: 'site-hit-start', name: 'SiteHitStart', ms: 1718467200000 },
      ],
    );
  }, runner ? { runner } : {});
} finally {
  db.close();
}

console.log(JSON.stringify({ ok: true, checked: ['version_three_fields', 'service_start_time_epoch_millis', 'power_health_descriptions', 'disk_dual_source_cross_refs'] }));
