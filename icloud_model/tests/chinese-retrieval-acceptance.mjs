/**
 * 中文检索与语义降级验收脚本，验证模型仓的两项核心职责：
 * 1. `ontology.knowledge` 中静态中文词汇、单位、收发方向与限定词的发布结果。
 * 2. 通过 `ontology/model`（`transform`）生成参数化 SQL，并使用具体绑定参数（`true` / `false` / `800` / `Offline`）在内存 SQLite 测试夹具上执行验证。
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

function findVocab(kind, term, ownerPrefix = null) {
  const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
  const target = norm(term);
  return vocabulary.filter((v) => {
    if (kind && v.kind !== kind) return false;
    if (ownerPrefix && !v.key.startsWith(ownerPrefix)) return false;
    const pool = [v.name, ...(v.aliases ?? []), v.doc].filter(Boolean);
    return pool.some((t) => norm(t).includes(target));
  });
}

function assertHit(kind, term, expectedKey, ownerPrefix = null) {
  const hits = findVocab(kind, term, ownerPrefix);
  assert.ok(
    hits.some((h) => h.key === expectedKey),
    `Expected term "${term}" (${kind}) to hit "${expectedKey}", got [${hits.map((h) => h.key).join(', ')}]`,
  );
  return vocabByKey.get(expectedKey);
}

// 1. 插槽功能类型与是否子卡
assertHit('Dimension', '功能类型', 'datasets/network_slot#dimensions/function_type');
assertHit('Dimension', '插槽功能类型', 'datasets/network_slot#dimensions/function_type');
assert.equal(facts.get('datasets/network_slot').dimensions.function_type.groupable, true);

const daughterCardVocab = assertHit('Dimension', '是否子卡', 'datasets/network_slot#dimensions/slot_is_daughter_card');
assertHit('Dimension', '子卡', 'datasets/network_slot#dimensions/slot_is_daughter_card');
assertHit('Dimension', '单板', 'datasets/network_slot#dimensions/slot_is_daughter_card');
assert.equal(facts.get('datasets/network_slot').fields.is_daughter_card.nullable, true);
assert.equal(facts.get('datasets/network_slot').fields.is_daughter_card.storage_type, 'Bool');
assert.ok(daughterCardVocab.doc.includes('true 表示子卡') && daughterCardVocab.doc.includes('false 表示单板'));
assert.ok(!/false\s*表示\s*子卡|true\s*表示\s*单板/.test(daughterCardVocab.doc));

// 2. 电源额定功率
assertHit('Dimension', '额定功率', 'datasets/server_psu#dimensions/rated_power');
assert.deepEqual(facts.get('datasets/server_psu').fields.rated_power.unit, {
  symbol: 'W',
  quantity: 'power',
  scale: 1,
});

// 3. 光功率（成对收发方向与设备角色）
assertHit('Measure', 'ONU 接收光功率', 'datasets/onu_kpi#measures/onu_rx_power');
assertHit('Measure', 'ONU 发送光功率', 'datasets/onu_kpi#measures/onu_tx_power');
assertHit('Measure', 'OLT 接收 ONU 光功率', 'datasets/onu_kpi#measures/onu_olt_rx');
assertHit('Measure', 'PON 端口发送光功率', 'datasets/pon_port_kpi#measures/pon_port_optics_tx_power');
assert.ok(!vocabByKey.get('datasets/onu_kpi#measures/onu_rx_power').aliases.some((a) => a.includes('发送')));
assert.ok(!vocabByKey.get('datasets/onu_kpi#measures/onu_tx_power').aliases.some((a) => a.includes('接收')));
assert.ok(!vocabByKey.get('datasets/pon_port_kpi#measures/pon_port_optics_tx_power').aliases.some((a) => a.includes('接收')));
assert.equal(facts.get('datasets/onu_kpi').fields.onu_hw_optics_rx_power.unit.symbol, 'dBm');
assert.equal(facts.get('datasets/pon_port_kpi').fields.onu_hw_optics_tx_power.unit.symbol, 'dBm');

// 4. 接口速率、包速率、带宽利用率与错误包数（收/发与单位区分）
assertHit('Measure', '接口接收速率', 'datasets/interface_kpi#measures/interface_rx_rate');
assertHit('Measure', '接口发送速率', 'datasets/interface_kpi#measures/interface_tx_rate');
assertHit('Measure', '接口接收包速率', 'datasets/interface_kpi#measures/interface_rx');
assertHit('Measure', '接口发送包速率', 'datasets/interface_kpi#measures/interface_tx');
assertHit('Measure', '接收组播包数速率', 'datasets/interface_kpi#measures/interface_multicast_rx');
assertHit('Measure', '发送组播包数速率', 'datasets/interface_kpi#measures/interface_multicast_tx');
assertHit('Measure', '接收广播包速率', 'datasets/interface_kpi#measures/interface_broadcast_rx');
assertHit('Measure', '发送广播包速率', 'datasets/interface_kpi#measures/interface_broadcast_tx');
assertHit('Measure', '接口流入带宽利用率', 'datasets/interface_kpi#measures/interface_in_band_usage_avg');
assertHit('Measure', '接口流出带宽利用率', 'datasets/interface_kpi#measures/interface_out_band_usage_avg');
assertHit('Measure', '接口接收错误包数', 'datasets/interface_kpi#measures/interface_in_errors');
assertHit('Measure', '接口发送错误包数', 'datasets/interface_kpi#measures/interface_out_errors');

assert.equal(facts.get('datasets/interface_kpi').fields.if_hc_in_octets_speed.unit.symbol, 'byte/s');
assert.equal(facts.get('datasets/interface_kpi').fields.if_hc_out_octets_speed.unit.symbol, 'byte/s');
assert.equal(facts.get('datasets/interface_kpi').fields.if_in_pkt_speed.unit.symbol, 'packets/s');
assert.equal(facts.get('datasets/interface_kpi').fields.tx_speed.unit.symbol, 'packets/s');
assert.ok(!vocabByKey.get('datasets/interface_kpi#measures/interface_rx_rate').aliases.some((a) => a.includes('包速率')));
assert.ok(!vocabByKey.get('datasets/interface_kpi#measures/interface_rx').aliases.some((a) => a.includes('字节')));

// 5. CPU 与内存限定词
assertHit('Measure', '整机 CPU 使用率', 'datasets/device_kpi#measures/cpu_usage');
assertHit('Measure', '单板 CPU 利用率', 'datasets/source_NetworkDeviceBoardKPI#measures/board_cpu_usage');
assertHit('Measure', '服务器 CPU 平均利用率', 'datasets/server_kpi#measures/server_cpu_usage');
assertHit('Measure', '存储设备 CPU 利用率', 'datasets/source_StorageDeviceKPI#measures/storage_cpu_usage');
assertHit('Measure', 'PON 设备 CPU 使用率', 'datasets/source_PonDeviceKPI#measures/pon_cpu_usage');
assertHit('Measure', 'ONU CPU 利用率', 'datasets/onu_kpi#measures/onu_cpu');

assertHit('Measure', '整机内存使用率', 'datasets/device_kpi#measures/memory_usage');
assertHit('Measure', '单板内存利用率', 'datasets/source_NetworkDeviceBoardKPI#measures/board_memory_usage');
assertHit('Measure', '服务器内存平均利用率', 'datasets/server_kpi#measures/server_memory_usage');
assertHit('Measure', '存储设备内存占用率', 'datasets/source_StorageDeviceKPI#measures/storage_memory_usage');
assertHit('Measure', 'PON 设备内存使用率', 'datasets/source_PonDeviceKPI#measures/pon_memory_usage');
assertHit('Measure', 'ONU 内存利用率', 'datasets/onu_kpi#measures/onu_mem');

// 6. 状态与类型枚举值中文检索
const dimTypeKey = (dsId, dimId) => facts.get(`datasets/${dsId}`).dimensions[dimId].type;
assertHit('Dimension', '设备状态', 'datasets/network_device#dimensions/unified_status');
assertHit('Value', '离线', `${dimTypeKey('network_device', 'unified_status')}#values/Offline`);
const deviceStatusDim = facts.get('datasets/network_device').dimensions.unified_status;
const offlineMember = deviceStatusDim.canonical_values.find((v) => v.id === 'Offline');
assert.ok(
  offlineMember &&
    offlineMember.wires.some((w) => w.Text === '1') &&
    offlineMember.wires.some((w) => w.Text === '3'),
  'DeviceStatus::Offline must map canonical wires "1" and "3"',
);
assertHit('Value', '激活电源', `${dimTypeKey('server_psu', 'work_mode')}#values/Active`);
assertHit('Value', '备电', `${dimTypeKey('server_psu', 'work_mode')}#values/Standby`);
assertHit('Value', 'LLDP发现', `${dimTypeKey('physical_link', 'physical_link_type')}#values/Lldp`);
assertHit('Value', 'SAS盘', `${dimTypeKey('source_SYS_StorageDisk', 'disk_type')}#values/Sas`);
assertHit('Value', 'NL_SAS盘', `${dimTypeKey('source_SYS_StorageDisk', 'disk_type')}#values/NlSas`);

const terminalStatusDim = facts.get('datasets/source_EntTerminalElement').dimensions.status;
for (const [id, wire, cn] of [
  ['Unknown', 99, '未知'],
  ['Unregistered', 0, '未上线'],
  ['Online', 1, '在线'],
  ['Offline', -1, '离线'],
]) {
  const member = terminalStatusDim.canonical_values.find((v) => v.id === id);
  assert.ok(member && member.wires.some((w) => w.Int === wire), `TerminalDeviceStatus.${id} must map wire ${wire}`);
  assertHit('Value', cn, `${terminalStatusDim.type}#values/${id}`);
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

function buildSlotDaughterCardIntent() {
  return {
    root: 's',
    nodes: [{ id: 's', dataset: 'ic::NETWORK_SLOT' }],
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
              op: '==',
              left: { kind: 'member', node: 's', member: 'slot_is_daughter_card' },
              right: { kind: 'parameter', index: 0, input_type: 'Bool', nullable: false, logical: null },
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
            { name: 'slot_id', value: { kind: 'member', node: 's', member: 'slot_id' } },
            { name: 'slot_name', value: { kind: 'member', node: 's', member: 'slot_name' } },
            { name: 'is_daughter_card', value: { kind: 'member', node: 's', member: 'slot_is_daughter_card' } },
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
      nodes: [{ id: 's', dataset: 'ic::NETWORK_SLOT' }],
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
      boundParams: q1.boundParams,
      rowCount: q1.rows.length,
      groups: q1.rows,
      sql: q1.sql,
    });

    // 7.2 slot_filter_subboard_true
    const q2a = await executeTransform(
      request,
      db,
      'slot_filter_subboard_true',
      'network_slot',
      buildSlotDaughterCardIntent(),
      { __dari_0: 1 },
    );
    assert.match(q2a.sql, /isDaughterCard\s*=\s*:__dari_0/);
    assert.equal(q2a.columns.find((c) => c.name === 'is_daughter_card')?.nullable, true);
    const subboardIds = q2a.rows.map((r) => r.slot_id).sort();
    assert.deepEqual(subboardIds, ['s1', 's5']);
    assert.ok(q2a.rows.every((r) => r.is_daughter_card === 1));
    executions.push({
      scenario: 'slot_filter_subboard_true',
      dataset: 'network_slot',
      boundParams: q2a.boundParams,
      rowCount: q2a.rows.length,
      rowIds: subboardIds,
      sql: q2a.sql,
    });

    // 7.3 slot_filter_board_false
    const q2b = await executeTransform(
      request,
      db,
      'slot_filter_board_false',
      'network_slot',
      buildSlotDaughterCardIntent(),
      { __dari_0: 0 },
    );
    assert.match(q2b.sql, /isDaughterCard\s*=\s*:__dari_0/);
    assert.equal(q2b.columns.find((c) => c.name === 'is_daughter_card')?.nullable, true);
    const boardIds = q2b.rows.map((r) => r.slot_id).sort();
    assert.deepEqual(boardIds, ['s2', 's3']);
    assert.ok(q2b.rows.every((r) => r.is_daughter_card === 0));
    const subboardIdSet = new Set(subboardIds);
    assert.ok(boardIds.every((id) => !subboardIdSet.has(id)), 'Subboard and board results must be disjoint');
    executions.push({
      scenario: 'slot_filter_board_false',
      dataset: 'network_slot',
      boundParams: q2b.boundParams,
      rowCount: q2b.rows.length,
      rowIds: boardIds,
      sql: q2b.sql,
    });

    // 7.4 验证未包 unwrap_or 时可空 Bool 过滤语义被显式拒绝（保留空值语义）
    let nullableBoolRejected = false;
    try {
      await request('ontology/model', {
        method: 'transform',
        input: {
          intent: {
            root: 's',
            nodes: [{ id: 's', dataset: 'ic::NETWORK_SLOT' }],
            steps: [
              {
                id: 'f',
                kind: 'filter',
                body: {
                  kind: 'binary',
                  op: '==',
                  left: { kind: 'member', node: 's', member: 'slot_is_daughter_card' },
                  right: { kind: 'parameter', index: 0, input_type: 'Bool', nullable: false, logical: null },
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
    assert.equal(nullableBoolRejected, true, 'Nullable Bool filter without unwrap_or! must be rejected');

    // 7.5 psu_rated_power_gt_800
    const q3 = await executeTransform(
      request,
      db,
      'psu_rated_power_gt_800',
      'server_psu',
      {
        root: 'p',
        nodes: [{ id: 'p', dataset: 'ic::SERVER_POWER_SUPPLY' }],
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
      nodes: [{ id: 'd', dataset: 'ic::NETWORK_DEVICE' }],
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
              { name: 'device_id', value: { kind: 'member', node: 'd', member: 'device_id' } },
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
      boundParams: q4.boundParams,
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
      vocabularyChecks: 'passed',
      nullableBoolGuard: 'rejected_without_unwrap_or',
      executions,
    },
    null,
    2,
  ),
);
