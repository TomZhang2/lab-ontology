/**
 * 中文检索精度与语义降级验收脚本，验证模型仓的两项核心职责：
 * 1. `ontology.knowledge` 中中文词汇的精确唯一命中、子串不串味、跨域防冲突，以及单位、收发方向与限定词发布结果。
 * 2. 通过 `ontology/model`（`transform`）基于词表解析出的成员标识与具体绑定参数生成参数化 SQL，并在内存 SQLite 夹具上执行验证。
 *
 * 注意：针对中文自然语言用户问句的端到端检索与参数抽取能力由下游检索与 Agent 流水线单独验证。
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

const ALL_SEARCH_KINDS = ['Dimension', 'Measure', 'Value'];
const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
const entryTexts = (v) => [v.name, ...(v.aliases ?? [])].filter(Boolean);

function findExactVocab(term, kinds = ALL_SEARCH_KINDS) {
  const kindSet = new Set(Array.isArray(kinds) ? kinds : [kinds]);
  const target = norm(term);
  return vocabulary.filter(
    (v) => kindSet.has(v.kind) && entryTexts(v).some((t) => norm(t) === target),
  );
}

function findSubstringVocab(term, kinds = ALL_SEARCH_KINDS) {
  const kindSet = new Set(Array.isArray(kinds) ? kinds : [kinds]);
  const target = norm(term);
  return vocabulary.filter(
    (v) => kindSet.has(v.kind) && entryTexts(v).some((t) => norm(t).includes(target)),
  );
}

function assertExactUniqueHit(term, expectedKey, kinds = ALL_SEARCH_KINDS) {
  const hits = findExactVocab(term, kinds);
  assert.deepEqual(
    hits.map((h) => h.key),
    [expectedKey],
    `Expected exact match for "${term}" (${[].concat(kinds).join(',')}) to uniquely hit "${expectedKey}", got [${hits.map((h) => h.key).join(', ')}]`,
  );
  return hits[0];
}

function assertSubstringUniqueHit(term, expectedKey, kinds = ALL_SEARCH_KINDS) {
  const hits = findSubstringVocab(term, kinds);
  assert.deepEqual(
    hits.map((h) => h.key),
    [expectedKey],
    `Expected substring match for "${term}" (${[].concat(kinds).join(',')}) to uniquely hit "${expectedKey}", got [${hits.map((h) => h.key).join(', ')}]`,
  );
  return hits[0];
}

function assertNoHit(term, kinds = ALL_SEARCH_KINDS) {
  const hits = findSubstringVocab(term, kinds);
  assert.deepEqual(
    hits.map((h) => h.key),
    [],
    `Expected substring match for "${term}" (${[].concat(kinds).join(',')}) to hit nothing, got [${hits.map((h) => h.key).join(', ')}]`,
  );
}

function assertExactNoHit(term, kinds = ALL_SEARCH_KINDS) {
  const hits = findExactVocab(term, kinds);
  assert.deepEqual(
    hits.map((h) => h.key),
    [],
    `Expected exact match for "${term}" (${[].concat(kinds).join(',')}) to hit nothing, got [${hits.map((h) => h.key).join(', ')}]`,
  );
}

function assertAllowedHits(term, expectedKeys, kinds = ALL_SEARCH_KINDS) {
  const hits = findSubstringVocab(term, kinds);
  const actual = [...new Set(hits.map((h) => h.key))].sort();
  const expected = [...new Set(expectedKeys)].sort();
  assert.deepEqual(
    actual,
    expected,
    `Expected substring match for "${term}" (${[].concat(kinds).join(',')}) to hit exactly [${expected.join(', ')}], got [${actual.join(', ')}]`,
  );
  return hits;
}

// 1. 插槽功能类型与是否子卡（含 Bool 取值词条与防「单板」撞车校验）
assertExactUniqueHit('插槽功能类型', 'datasets/network_slot#dimensions/function_type');
assertSubstringUniqueHit('插槽功能类型', 'datasets/network_slot#dimensions/function_type');
assertExactNoHit('功能类型', 'Dimension');
assert.equal(facts.get('datasets/network_slot').dimensions.function_type.groupable, true);

const slotCardDim = facts.get('datasets/network_slot').dimensions.slot_is_daughter_card;
assertExactUniqueHit('是否子卡', 'datasets/network_slot#dimensions/slot_is_daughter_card');
assertSubstringUniqueHit('是否子卡', 'datasets/network_slot#dimensions/slot_is_daughter_card');
const daughterCardVal = assertExactUniqueHit('子卡', `${slotCardDim.type}#values/DaughterCard`);
assertExactUniqueHit('槽位单板', `${slotCardDim.type}#values/MainBoard`);
const mainBoardVal = assertSubstringUniqueHit('槽位单板', `${slotCardDim.type}#values/MainBoard`);
// 裸「单板」绝不能命中 slot_is_daughter_card 维度，也不能作为任何词条的精确全称
assert.equal(
  findSubstringVocab('单板', 'Dimension').some(
    (v) => v.key === 'datasets/network_slot#dimensions/slot_is_daughter_card',
  ),
  false,
  'Bare "单板" must not hit slot_is_daughter_card dimension',
);
assertExactNoHit('单板', ALL_SEARCH_KINDS);
assert.equal(facts.get('datasets/network_slot').fields.is_daughter_card.nullable, true);
assert.equal(facts.get('datasets/network_slot').fields.is_daughter_card.storage_type, 'Bool');

// 2. 电源额定功率与服务器功率（角色前缀正交）
assertExactUniqueHit('额定功率', 'datasets/server_psu#dimensions/rated_power');
assertSubstringUniqueHit('额定功率', 'datasets/server_psu#dimensions/rated_power');
assertNoHit('电源功率');
assert.deepEqual(facts.get('datasets/server_psu').fields.rated_power.unit, {
  symbol: 'W',
  quantity: 'power',
  scale: 1,
});
for (const [term, expectedKey] of [
  ['服务器设备功率', 'datasets/server_kpi#measures/server_system_power'],
  ['服务器平均功率', 'datasets/server_kpi#measures/server_average_power'],
  ['服务器峰值功率', 'datasets/server_kpi#measures/server_peak_power'],
]) {
  assertExactUniqueHit(term, expectedKey);
  assertSubstringUniqueHit(term, expectedKey);
}

// 3. 光功率（跨 kind 唯一命中均值 + 插入式采样维度/极值 + 以太网口维度 + 断茎防串味）
for (const [term, expectedKey] of [
  ['ONU 接收光功率', 'datasets/onu_kpi#measures/onu_rx_power'],
  ['ONU 发送光功率', 'datasets/onu_kpi#measures/onu_tx_power'],
  ['OLT 侧接收 ONU 的光功率', 'datasets/onu_kpi#measures/onu_olt_rx'],
  ['PON 端口发送光功率', 'datasets/pon_port_kpi#measures/pon_port_optics_tx_power'],
  ['PON 以太网口接收光功率', 'datasets/source_PonDeviceEthernetPortKPI#dimensions/hw_optics_rx_power'],
  ['PON 以太网口发送光功率', 'datasets/source_PonDeviceEthernetPortKPI#dimensions/hw_optics_tx_power'],
]) {
  assertExactUniqueHit(term, expectedKey);
  assertSubstringUniqueHit(term, expectedKey);
}
for (const [term, expectedKey] of [
  ['ONU 接收最大光功率', 'datasets/onu_kpi#measures/onu_rx_power_max'],
  ['ONU 接收最小光功率', 'datasets/onu_kpi#measures/onu_rx_power_min'],
  ['ONU 发送最大光功率', 'datasets/onu_kpi#measures/onu_tx_power_max'],
  ['ONU 发送最小光功率', 'datasets/onu_kpi#measures/onu_tx_power_min'],
  ['OLT 侧接收 ONU 的最大光功率', 'datasets/onu_kpi#measures/onu_olt_rx_max'],
  ['OLT 侧接收 ONU 的最小光功率', 'datasets/onu_kpi#measures/onu_olt_rx_min'],
  ['PON 端口发送最大光功率', 'datasets/pon_port_kpi#measures/pon_port_optics_tx_power_max'],
  ['PON 端口发送最小光功率', 'datasets/pon_port_kpi#measures/pon_port_optics_tx_power_min'],
]) {
  assertExactUniqueHit(term, expectedKey);
  assertSubstringUniqueHit(term, expectedKey);
}
assertExactUniqueHit('ONU 接收采样光功率', 'datasets/onu_kpi#dimensions/onu_hw_optics_rx_power');
assertExactUniqueHit('ONU 发送采样光功率', 'datasets/onu_kpi#dimensions/onu_hw_optics_tx_power');
assertExactUniqueHit('OLT 侧接收 ONU 的采样光功率', 'datasets/onu_kpi#dimensions/hw_gpon_ont_optics_olt_rx_ont_power');
assertExactUniqueHit('PON 端口发送采样光功率', 'datasets/pon_port_kpi#dimensions/onu_hw_optics_tx_power');

assertNoHit('光模块发送光功率');
assertNoHit('光模块接收光功率');
assertNoHit('ONU 光功率');
assertAllowedHits(
  '接收光功率',
  [
    'datasets/onu_kpi#measures/onu_rx_power',
    'datasets/source_PonDeviceEthernetPortKPI#dimensions/hw_optics_rx_power',
  ],
  ['Dimension', 'Measure'],
);
assertAllowedHits(
  '发送光功率',
  [
    'datasets/onu_kpi#measures/onu_tx_power',
    'datasets/pon_port_kpi#measures/pon_port_optics_tx_power',
    'datasets/source_PonDeviceEthernetPortKPI#dimensions/hw_optics_tx_power',
  ],
  ['Dimension', 'Measure'],
);
assert.equal(facts.get('datasets/onu_kpi').fields.onu_hw_optics_rx_power.unit.symbol, 'dBm');
assert.equal(facts.get('datasets/pon_port_kpi').fields.onu_hw_optics_tx_power.unit.symbol, 'dBm');

// 4. 接口与 PON/ONU 速率、包速率、带宽利用率与错误包数（量纲区分 + 去冗余近义）
for (const [term, expectedKey] of [
  ['接口接收字节速率', 'datasets/interface_kpi#measures/interface_rx_rate'],
  ['接口发送字节速率', 'datasets/interface_kpi#measures/interface_tx_rate'],
  ['接口接收速率', 'datasets/interface_kpi#measures/interface_rx_rate'],
  ['接口发送速率', 'datasets/interface_kpi#measures/interface_tx_rate'],
  ['接口接收包速率', 'datasets/interface_kpi#measures/interface_rx'],
  ['接口发送包速率', 'datasets/interface_kpi#measures/interface_tx'],
  ['接口接收组播包速率', 'datasets/interface_kpi#measures/interface_multicast_rx'],
  ['接口发送组播包速率', 'datasets/interface_kpi#measures/interface_multicast_tx'],
  ['接口接收广播包速率', 'datasets/interface_kpi#measures/interface_broadcast_rx'],
  ['接口发送广播包速率', 'datasets/interface_kpi#measures/interface_broadcast_tx'],
  ['接口流入带宽利用率', 'datasets/interface_kpi#measures/interface_in_band_usage_avg'],
  ['接口流出带宽利用率', 'datasets/interface_kpi#measures/interface_out_band_usage_avg'],
  ['接口接收错误包数', 'datasets/interface_kpi#measures/interface_in_errors'],
  ['接口发送错误包数', 'datasets/interface_kpi#measures/interface_out_errors'],
  ['ONU 接收字节速率', 'datasets/onu_kpi#measures/onu_rx'],
  ['ONU 发送字节速率', 'datasets/onu_kpi#measures/onu_tx'],
  ['PON 端口接收字节速率', 'datasets/pon_port_kpi#measures/pon_port_rx_rate'],
  ['PON 端口发送字节速率', 'datasets/pon_port_kpi#measures/pon_port_tx_rate'],
]) {
  assertExactUniqueHit(term, expectedKey);
  assertSubstringUniqueHit(term, expectedKey);
}
assertNoHit('接口入方向字节速率');
assertNoHit('接口出方向字节速率');
assertExactNoHit('接收组播包数速率');
assertExactNoHit('发送组播包数速率');
assertExactNoHit('包速率');
assertExactNoHit('接收速率');
assertExactNoHit('发送速率');

assert.equal(facts.get('datasets/interface_kpi').fields.if_hc_in_octets_speed.unit.symbol, 'byte/s');
assert.equal(facts.get('datasets/interface_kpi').fields.if_hc_out_octets_speed.unit.symbol, 'byte/s');
assert.equal(facts.get('datasets/interface_kpi').fields.if_in_pkt_speed.unit.symbol, 'packets/s');
assert.equal(facts.get('datasets/interface_kpi').fields.tx_speed.unit.symbol, 'packets/s');

// 5. CPU 与内存限定词（角色前缀 + 插入式统计量 + 禁止无角色泛名）
for (const [term, expectedKey] of [
  ['网络设备整机 CPU 利用率', 'datasets/device_kpi#measures/cpu_usage'],
  ['网络设备整机 CPU 峰值利用率', 'datasets/device_kpi#measures/cpu_peak'],
  ['网络设备整机 CPU 最小利用率', 'datasets/device_kpi#measures/device_cpu_sample_min'],
  ['单板 CPU 利用率', 'datasets/source_NetworkDeviceBoardKPI#measures/board_cpu_usage'],
  ['单板 CPU 最大利用率', 'datasets/source_NetworkDeviceBoardKPI#measures/board_cpu_usage_max'],
  ['单板 CPU 最小利用率', 'datasets/source_NetworkDeviceBoardKPI#measures/board_cpu_usage_min'],
  ['服务器 CPU 利用率', 'datasets/server_kpi#measures/server_cpu_usage'],
  ['服务器 CPU 平均利用率', 'datasets/server_kpi#measures/server_cpu_usage'],
  ['服务器 CPU 峰值利用率', 'datasets/server_kpi#measures/server_cpu_peak'],
  ['服务器 CPU 最小利用率', 'datasets/server_kpi#measures/server_cpu_sample_min'],
  ['存储设备 CPU 利用率', 'datasets/source_StorageDeviceKPI#measures/storage_cpu_usage'],
  ['PON 设备 CPU 利用率', 'datasets/source_PonDeviceKPI#measures/pon_cpu_usage'],
  ['ONU CPU 利用率', 'datasets/onu_kpi#measures/onu_cpu'],
  ['网络设备整机内存利用率', 'datasets/device_kpi#measures/memory_usage'],
  ['单板内存利用率', 'datasets/source_NetworkDeviceBoardKPI#measures/board_memory_usage'],
  ['服务器内存利用率', 'datasets/server_kpi#measures/server_memory_usage'],
  ['服务器内存平均利用率', 'datasets/server_kpi#measures/server_memory_usage'],
  ['存储设备内存利用率', 'datasets/source_StorageDeviceKPI#measures/storage_memory_usage'],
  ['PON 设备内存利用率', 'datasets/source_PonDeviceKPI#measures/pon_memory_usage'],
  ['ONU 内存利用率', 'datasets/onu_kpi#measures/onu_mem'],
]) {
  assertExactUniqueHit(term, expectedKey);
  assertSubstringUniqueHit(term, expectedKey);
}

assertExactNoHit('设备 CPU 利用率');
assertNoHit('设备内存占用率');
assertExactNoHit('设备内存利用率');
assertExactNoHit('CPU 利用率');
assertExactNoHit('CPU 使用率');
assertAllowedHits(
  'CPU 利用率',
  [
    'datasets/device_kpi#measures/cpu_usage',
    'datasets/device_kpi#measures/device_cpu_latest',
    'datasets/source_NetworkDeviceBoardKPI#measures/board_cpu_usage',
    'datasets/server_kpi#measures/server_cpu_usage',
    'datasets/server_kpi#measures/server_cpu_latest',
    'datasets/source_StorageDeviceKPI#measures/storage_cpu_usage',
    'datasets/source_PonDeviceKPI#measures/pon_cpu_usage',
    'datasets/onu_kpi#measures/onu_cpu',
  ],
  'Measure',
);

// 6. 状态与类型枚举值中文检索与消歧
const dimTypeKey = (dsId, dimId) => facts.get(`datasets/${dsId}`).dimensions[dimId].type;
assertNoHit('统一状态');
assertAllowedHits(
  '设备状态',
  [
    'datasets/network_device#dimensions/unified_status',
    'datasets/server_device#dimensions/unified_status',
    'datasets/storage_device#dimensions/unified_status',
    'datasets/fc_switch_device#dimensions/unified_status',
    'datasets/pon_device#dimensions/unified_status',
    'datasets/pon_olt_role#dimensions/unified_status',
    'datasets/pon_onu_role#dimensions/unified_status',
    'datasets/collaboration_device#dimensions/unified_status',
  ],
  'Dimension',
);
assert.ok(
  findExactVocab('离线', 'Value').some(
    (v) => v.key === `${dimTypeKey('network_device', 'unified_status')}#values/Offline`,
  ),
);
const deviceStatusDim = facts.get('datasets/network_device').dimensions.unified_status;
const offlineMember = deviceStatusDim.canonical_values.find((v) => v.id === 'Offline');
assert.ok(
  offlineMember &&
    offlineMember.wires.some((w) => w.Text === '1') &&
    offlineMember.wires.some((w) => w.Text === '3'),
  'DeviceStatus::Offline must map canonical wires "1" and "3"',
);

assertSubstringUniqueHit('激活电源', `${dimTypeKey('server_psu', 'work_mode')}#values/Active`);
assertSubstringUniqueHit('备电', `${dimTypeKey('server_psu', 'work_mode')}#values/Standby`);
assert.equal(
  vocabByKey.get(`${dimTypeKey('server_psu', 'work_mode')}#values/Unknown`)?.aliases.includes('未知'),
  false,
);
assertSubstringUniqueHit('LLDP发现', `${dimTypeKey('physical_link', 'physical_link_type')}#values/Lldp`);
assertExactUniqueHit('SAS盘', `${dimTypeKey('source_SYS_StorageDisk', 'disk_type')}#values/Sas`);
assertSubstringUniqueHit('SAS盘', `${dimTypeKey('source_SYS_StorageDisk', 'disk_type')}#values/Sas`);
assertExactUniqueHit('近线 SAS 磁盘', `${dimTypeKey('source_SYS_StorageDisk', 'disk_type')}#values/NlSas`);
assertSubstringUniqueHit('近线 SAS 磁盘', `${dimTypeKey('source_SYS_StorageDisk', 'disk_type')}#values/NlSas`);
assertSubstringUniqueHit('天关设备', `${dimTypeKey('network_device', 'device_class')}#values/Tianguan`);
assertSubstringUniqueHit('其他网络设备', `${dimTypeKey('network_device', 'device_class')}#values/Others`);
assertExactNoHit('刀片');
assertAllowedHits(
  '刀片服务器',
  [
    `${dimTypeKey('server_device', 'server_class')}#values/NeCategoryServerBlade`,
    `${dimTypeKey('server_device', 'server_class')}#values/NeCategoryServerChassis`,
  ],
  'Value',
);
assertExactUniqueHit('非占用', `${dimTypeKey('port', 'port_occupancy')}#values/Idle`);
assertExactUniqueHit('HPE存储设备', `${dimTypeKey('storage_device', 'storage_device_subclass')}#values/HpeStorageDevice`);

const terminalStatusDim = facts.get('datasets/source_EntTerminalElement').dimensions.status;
for (const [id, wire, cn] of [
  ['Unknown', 99, '未知'],
  ['Unregistered', 0, '未上线'],
  ['Online', 1, '在线'],
  ['Offline', -1, '离线'],
]) {
  const member = terminalStatusDim.canonical_values.find((v) => v.id === id);
  assert.ok(member && member.wires.some((w) => w.Int === wire), `TerminalDeviceStatus.${id} must map wire ${wire}`);
  assert.ok(
    findExactVocab(cn, 'Value').some((v) => v.key === `${terminalStatusDim.type}#values/${id}`),
    `Expected "${cn}" to hit ${terminalStatusDim.type}#values/${id}`,
  );
}

// 7. 通过 telora-run 执行 ontology/model（transform）降级与内存 SQLite 夹具实参查询验证
function createFixtureDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE EnterpriseSlot (
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      functionType TEXT,
      isDaughterCard INTEGER
    );
    INSERT INTO EnterpriseSlot (id, name, functionType, isDaughterCard) VALUES
      ('s1', 'slot-fan-sub', 'FAN', 1),
      ('s2', 'slot-pwr-main', 'PWR', 0),
      ('s3', 'slot-other-main', 'OTHER', 0),
      ('s4', 'slot-fan-nullcard', 'FAN', NULL),
      ('s5', 'slot-nullfn-sub', NULL, 1);

    CREATE TABLE PhysicalServerPSU (
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      ratedPower INTEGER
    );
    INSERT INTO PhysicalServerPSU (id, name, ratedPower) VALUES
      ('p1', 'psu-600w', 600),
      ('p2', 'psu-800w-boundary', 800),
      ('p3', 'psu-1200w', 1200),
      ('p4', 'psu-null', NULL);

    CREATE TABLE EntNetworkElementView (
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      unifiedStatus TEXT
    );
    INSERT INTO EntNetworkElementView (id, name, unifiedStatus) VALUES
      ('d0', 'dev-normal', '0'),
      ('d1', 'dev-offline-1', '1'),
      ('d2', 'dev-alarm', '2'),
      ('d3', 'dev-offline-3', '3'),
      ('d4', 'dev-unregistered', '4'),
      ('d5', 'dev-null', NULL);
  `);
  return db;
}

async function executeTransform(request, db, scenario, dataset, intent, namedParams = {}) {
  const res = await request('ontology/model', { method: 'transform', input: { intent } });
  const sql = res?.sql ?? '';
  assert.ok(sql.length > 0, `${scenario} (${dataset}): expected non-empty SQL in response ${JSON.stringify(res)}`);
  const bindings = res.bindings ?? [];
  const args = Object.keys(namedParams).length > 0 ? [namedParams, ...bindings] : bindings;
  const rows = db.prepare(sql).all(...args);
  return {
    sql,
    bindings,
    columns: res.columns ?? [],
    boundParams: namedParams,
    rows: rows.map((r) => ({ ...r })),
  };
}

function buildSlotCardKindIntent(logicalTypeKey, valueMemberId) {
  return {
    root: 's',
    nodes: [{ id: 's', dataset: 'ic::NetworkSlot::SOURCE' }],
    steps: [
      {
        id: 'f',
        kind: 'filter',
        body: {
          kind: 'call',
          name: 'unwrap_or',
          args: [
            {
              kind: 'mapped_comparison',
              value: { kind: 'member', node: 's', member: 'slot_is_daughter_card' },
              logical: logicalTypeKey,
              member: valueMemberId,
              op: 'Eq',
            },
            { kind: 'parameter', index: 0, input_type: 'Bool', nullable: false, logical: null, literal_false: true },
          ],
        },
      },
      {
        id: 'p',
        kind: 'project',
        body: {
          kind: 'record',
          fields: [
            { name: 'slot_id', value: { kind: 'member', node: 's', member: 'slot_id' } },
            { name: 'slot_name', value: { kind: 'member', node: 's', member: 'slot_name' } },
            { name: 'slot_card_kind', value: { kind: 'member', node: 's', member: 'slot_is_daughter_card' } },
          ],
        },
      },
      {
        id: 'o',
        kind: 'order_by',
        body: { terms: [{ direction: 'Asc', value: { kind: 'output', name: 'slot_id' } }] },
      },
      { id: 't', kind: 'take', body: { count: 50 } },
    ],
  };
}

const executions = [];
const db = createFixtureDatabase();
try {
  await withKnowledgeRunner(artifact, async (_info, request) => {
    // 7.1 slot_group_by_function_type
    const q1 = await executeTransform(request, db, 'slot_group_by_function_type', 'network_slot', {
      root: 's',
      nodes: [{ id: 's', dataset: 'ic::NetworkSlot::SOURCE' }],
      steps: [
        {
          id: 'p',
          kind: 'project',
          body: {
            kind: 'record',
            fields: [
              { name: 'function_type', value: { kind: 'member', node: 's', member: 'function_type' } },
              { name: 'slot_count', value: { kind: 'member', node: 's', member: 'slot_count' } },
            ],
          },
        },
        {
          id: 'o',
          kind: 'order_by',
          body: { terms: [{ direction: 'Desc', value: { kind: 'output', name: 'slot_count' } }] },
        },
        { id: 't', kind: 'take', body: { count: 50 } },
      ],
    });
    assert.match(q1.sql, /GROUP BY/i);
    assert.match(q1.sql, /functionType/);
    const functionTypeCounts = new Map(q1.rows.map((r) => [r.function_type, r.slot_count]));
    assert.equal(q1.rows.length, 4);
    assert.equal(functionTypeCounts.get('Fan'), 2);
    assert.equal(functionTypeCounts.get('Pwr'), 1);
    assert.equal(functionTypeCounts.get('Other'), 1);
    assert.equal(functionTypeCounts.get(null), 1);
    executions.push({
      scenario: 'slot_group_by_function_type',
      dataset: 'network_slot',
      bindings: q1.bindings,
      rowCount: q1.rows.length,
      groups: q1.rows,
      sql: q1.sql,
    });

    // 7.2 slot_filter_subboard (基于词表命中「子卡」动态解析枚举成员 DaughterCard)
    const subboardLogical = daughterCardVal.key.split('#')[0];
    const subboardMember = daughterCardVal.name;
    const q2a = await executeTransform(
      request,
      db,
      'slot_filter_subboard',
      'network_slot',
      buildSlotCardKindIntent(subboardLogical, subboardMember),
    );
    assert.match(q2a.sql, /isDaughterCard\s*=/);
    assert.ok(q2a.bindings.includes(true));
    assert.equal(q2a.columns.find((c) => c.name === 'slot_card_kind')?.nullable, true);
    const subboardIds = q2a.rows.map((r) => r.slot_id).sort();
    assert.deepEqual(subboardIds, ['s1', 's5']);
    assert.ok(q2a.rows.every((r) => r.slot_card_kind === subboardMember));
    executions.push({
      scenario: 'slot_filter_subboard',
      dataset: 'network_slot',
      resolvedValueMember: subboardMember,
      bindings: q2a.bindings,
      rowCount: q2a.rows.length,
      rowIds: subboardIds,
      sql: q2a.sql,
    });

    // 7.3 slot_filter_board (基于词表命中「槽位单板」动态解析枚举成员 MainBoard)
    const mainBoardLogical = mainBoardVal.key.split('#')[0];
    const mainBoardMember = mainBoardVal.name;
    const q2b = await executeTransform(
      request,
      db,
      'slot_filter_board',
      'network_slot',
      buildSlotCardKindIntent(mainBoardLogical, mainBoardMember),
    );
    assert.match(q2b.sql, /isDaughterCard\s*=/);
    assert.ok(q2b.bindings.includes(false));
    assert.equal(q2b.columns.find((c) => c.name === 'slot_card_kind')?.nullable, true);
    const boardIds = q2b.rows.map((r) => r.slot_id).sort();
    assert.deepEqual(boardIds, ['s2', 's3']);
    assert.ok(q2b.rows.every((r) => r.slot_card_kind === mainBoardMember));
    const subboardIdSet = new Set(subboardIds);
    assert.ok(boardIds.every((id) => !subboardIdSet.has(id)), 'Subboard and board results must be disjoint');
    executions.push({
      scenario: 'slot_filter_board',
      dataset: 'network_slot',
      resolvedValueMember: mainBoardMember,
      bindings: q2b.bindings,
      rowCount: q2b.rows.length,
      rowIds: boardIds,
      sql: q2b.sql,
    });

    // 7.4 验证未包 unwrap_or 时可空映射比较被显式拒绝（保留空值语义）
    let nullableBoolRejected = false;
    try {
      await request('ontology/model', {
        method: 'transform',
        input: {
          intent: {
            root: 's',
            nodes: [{ id: 's', dataset: 'ic::NetworkSlot::SOURCE' }],
            steps: [
              {
                id: 'f',
                kind: 'filter',
                body: {
                  kind: 'mapped_comparison',
                  value: { kind: 'member', node: 's', member: 'slot_is_daughter_card' },
                  logical: subboardLogical,
                  member: subboardMember,
                  op: 'Eq',
                },
              },
              {
                id: 'p',
                kind: 'project',
                body: {
                  kind: 'record',
                  fields: [{ name: 'slot_id', value: { kind: 'member', node: 's', member: 'slot_id' } }],
                },
              },
              { id: 'o', kind: 'order_by', body: { terms: [{ direction: 'Asc', value: { kind: 'output', name: 'slot_id' } }] } },
              { id: 't', kind: 'take', body: { count: 10 } },
            ],
          },
        },
      });
    } catch (err) {
      assert.match(String(err.message), /unwrap_or/);
      nullableBoolRejected = true;
    }
    assert.equal(nullableBoolRejected, true, 'Nullable SlotCardKind filter without unwrap_or must be rejected');

    // 7.5 psu_rated_power_gt_800
    const q3 = await executeTransform(
      request,
      db,
      'psu_rated_power_gt_800',
      'server_psu',
      {
        root: 'p',
        nodes: [{ id: 'p', dataset: 'ic::ServerPowerSupply::SOURCE' }],
        steps: [
          {
            id: 'f',
            kind: 'filter',
            body: {
              kind: 'call',
              name: 'unwrap_or',
              args: [
                {
                  kind: 'binary',
                  op: '>',
                  left: { kind: 'member', node: 'p', member: 'rated_power' },
                  right: {
                    kind: 'parameter',
                    index: 0,
                    input_type: 'Int',
                    nullable: false,
                    logical: 'types/ontology%2Fquantity%3A%3AIntegerWatts',
                  },
                },
                { kind: 'parameter', index: 1, input_type: 'Bool', nullable: false, logical: null, literal_false: true },
              ],
            },
          },
          {
            id: 'p',
            kind: 'project',
            body: {
              kind: 'record',
              fields: [
                { name: 'id', value: { kind: 'member', node: 'p', member: 'id' } },
                { name: 'name', value: { kind: 'member', node: 'p', member: 'name' } },
                { name: 'rated_power', value: { kind: 'member', node: 'p', member: 'rated_power' } },
              ],
            },
          },
          {
            id: 'o',
            kind: 'order_by',
            body: { terms: [{ direction: 'Asc', value: { kind: 'output', name: 'id' } }] },
          },
          { id: 't', kind: 'take', body: { count: 50 } },
        ],
      },
      { __dari_0: 800 },
    );
    assert.match(q3.sql, /ratedPower\s*>\s*:__dari_0/);
    assert.equal(q3.columns.find((c) => c.name === 'rated_power')?.type, 'Int');
    const psuIds = q3.rows.map((r) => r.id);
    assert.deepEqual(psuIds, ['p3']);
    assert.equal(q3.rows[0].rated_power, 1200);
    executions.push({
      scenario: 'psu_rated_power_gt_800',
      dataset: 'server_psu',
      boundParams: q3.boundParams,
      rowCount: q3.rows.length,
      rowIds: psuIds,
      sql: q3.sql,
    });

    // 7.6 network_device_offline
    const q4 = await executeTransform(request, db, 'network_device_offline', 'network_device', {
      root: 'd',
      nodes: [{ id: 'd', dataset: 'ic::NetworkDevice::SOURCE' }],
      steps: [
        {
          id: 'f',
          kind: 'filter',
          body: {
            kind: 'call',
            name: 'unwrap_or',
            args: [
              {
                kind: 'mapped_comparison',
                value: { kind: 'member', node: 'd', member: 'unified_status' },
                logical: 'types/icloud_model%2Ftyped%2Finventory%3A%3ADeviceStatus',
                member: 'Offline',
                op: 'Eq',
              },
              { kind: 'parameter', index: 0, input_type: 'Bool', nullable: false, logical: null, literal_false: true },
            ],
          },
        },
        {
          id: 'p',
          kind: 'project',
          body: {
            kind: 'record',
            fields: [
              { name: 'device_id', value: { kind: 'member', node: 'd', member: 'id' } },
              { name: 'device_name', value: { kind: 'member', node: 'd', member: 'device_name' } },
              { name: 'unified_status', value: { kind: 'member', node: 'd', member: 'unified_status' } },
            ],
          },
        },
        {
          id: 'o',
          kind: 'order_by',
          body: { terms: [{ direction: 'Asc', value: { kind: 'output', name: 'device_id' } }] },
        },
        { id: 't', kind: 'take', body: { count: 50 } },
      ],
    });
    assert.match(q4.sql, /unifiedStatus\s+IN\s*\(/i);
    const q4WireText = JSON.stringify({ sql: q4.sql, bindings: q4.bindings });
    assert.ok(q4WireText.includes("'1'") || q4WireText.includes('"1"'));
    assert.ok(q4WireText.includes("'3'") || q4WireText.includes('"3"'));
    const offlineDeviceIds = q4.rows.map((r) => r.device_id).sort();
    assert.deepEqual(offlineDeviceIds, ['d1', 'd3']);
    executions.push({
      scenario: 'network_device_offline',
      dataset: 'network_device',
      bindings: q4.bindings,
      rowCount: q4.rows.length,
      rowIds: offlineDeviceIds,
      sql: q4.sql,
    });
  }, runner ? { runner } : {});
} finally {
  db.close();
}

console.log(
  JSON.stringify(
    {
      ok: true,
      vocabularyChecks: 'strict_precision_passed',
      nullableBoolGuard: 'rejected_without_unwrap_or',
      executions,
    },
    null,
    2,
  ),
);
