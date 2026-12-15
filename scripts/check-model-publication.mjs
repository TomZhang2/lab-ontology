// 同一制品的知识、类型化转换与脱离模型后的参数绑定验收。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const [artifact, adapter] = process.argv.slice(2);
assert.ok(artifact && adapter, 'Usage: node scripts/check-model-publication.mjs <ic-model.wasm> <telora-model.ts>');
const adapterUrl = pathToFileURL(resolve(adapter));
const requireAdapter = createRequire(adapterUrl);
const { encodeIntent, verifyReceipt, proofTarget } = await import(pathToFileURL(requireAdapter.resolve(Object.keys(requireAdapter('../package.json').dependencies).find(name=>name.endsWith('/dari-core')))));
const { openModel } = await import(adapterUrl);
const module = new WebAssembly.Module(readFileSync(artifact));
const sections = WebAssembly.Module.customSections(module, 'telora.build.information');
assert.equal(sections.length, 1);
const knowledge = JSON.parse(new TextDecoder().decode(sections[0])).entries['ontology.knowledge'];
assert.ok(knowledge, 'single artifact must publish knowledge');
const { graph } = new Function('data', knowledge.program)(knowledge.data);
const datasets = new Set(graph.facts.filter(f => f.key.startsWith('datasets/')).map(f => f.key.slice(9)));
const generation = JSON.parse(readFileSync(new URL('../icloud_model/data/generation-contract.json', import.meta.url))).model;
const host = await openModel(artifact);
const database = new DatabaseSync(':memory:');
let closed = false;
try {
  assert.deepEqual(datasets, new Set(generation.datasets.map(d => d.id)));
  assert.deepEqual(new Set(host.contract.datasets.map(d => d.id)), datasets);
  assert.deepEqual(new Set(host.contract.relations.map(r => r.id)), new Set(graph.relations.map(r => r.value.relation)));
  assert.ok(host.contract.codec_module.includes('createCodecs'));
  assert.ok(host.model.types['ic::AlarmSeverity']);
  assert.ok(host.model.types['ic::DeviceClass']);
  const alarm=host.model.datasets['ic::CurrentAlarm::SOURCE'];
  assert(alarm.members.alarm_severity);
  assert(!alarm.members.alarm_severity_raw, 'Closed enums expose the typed field directly');
  const device = host.model.datasets['ic::NetworkDevice::SOURCE'];
  assert(device.members.device_class_raw);
  assert(device.members.device_class, 'Open source keeps parallel raw and classification members');
  const datasetsById = new Map(Object.values(host.model.datasets).map(d => [d.id, d]));
  let plans = 0;
  function transform(dataset, member, predicate, orderMember) {
    const reference = { kind: 'member', node: 0, member };
    const intent = { kind: 'query', root: 0, nodes: [{ kind: 'node', index: 0, id: 'a', dataset }], steps: [
      ...(predicate ? [{ id: 'filter', kind: 'filter', predicate: predicate(reference) }] : []),
      { id: 'project', kind: 'project', value: { kind: 'record', fields: { value: reference } } },
      { id: 'order', kind: 'order_by', terms: [{ direction: 'Asc', value: orderMember ? {kind:'member',node:0,member:orderMember} : { kind: 'output', name: 'value' } }] },
      { id: 'take', kind: 'take', count: 10 }
    ] };
    const encoded = encodeIntent(intent);
    const result = host.model.check_type(intent, encoded);
    verifyReceipt(result.receipt, proofTarget(intent, host.model.contractId, encoded));
    assert.ok(result.maxRows <= 10);
    assert.deepEqual(Object.keys(result.element.fields), ['value']);
    assert.ok(result.plan.checked.sql);
    plans++;
    return result.plan;
  }
  for (const dataset of Object.values(host.model.datasets)) {
    const member = Object.values(dataset.members).find(m => {
      const type=m.type.kind==='option'?m.type.inner:m.type;
      return m.kind==='dimension' && (!type.codec?.variants || type.codec.order?.length);
    });
    assert.ok(member, dataset.id);
    transform(dataset, member);
  }
  // Each published counter is a scalar aggregate without a fabricated identity grouping.
  for (const fact of graph.facts.filter(f => f.key.startsWith('datasets/'))) {
    const counters = fact.value.props.flatMap(prop => prop.counters);
    if (!counters.length) continue;
    const id = decodeURIComponent(counters[0].split('#measures/')[1]);
    const dataset = datasetsById.get(fact.key.slice(9));
    const member = Object.values(dataset.members).find(member => member.id === id);
    assert(member, `${fact.key}: missing public counter ${id}`);
    const intent = {kind:'query',root:0,nodes:[{kind:'node',index:0,id:'a',dataset}],steps:[
      {id:'project',kind:'project',value:{kind:'record',fields:{n:{kind:'member',node:0,member}}}},
      {id:'take',kind:'take',count:1}
    ]};
    const encoded = encodeIntent(intent);
    const result = host.model.check_type(intent, encoded);
    verifyReceipt(result.receipt, proofTarget(intent, host.model.contractId, encoded));
    assert.equal(result.maxRows, 1);
    assert.equal(result.element.fields.n.name, 'Int');
    plans++;
  }
  const id = device.members.id;
  assert.ok(id);
  const type = id.type.kind === 'option' ? id.type.inner : id.type;
  const plan = transform(device, id, left => ({ kind: 'binary', op: '==', left, right: { kind: 'parameter', index: 0, type } }));
  const constants = transform(device, id, left => ({ kind: 'binary', op: '==', left, right: { kind: 'literal', value: 'd1', type } }));
  const severityPlan=transform(alarm,alarm.members.alarm_severity);
  const classificationPlan=transform(device,device.members.device_class,undefined,id);
  const rawClassPlan=transform(device,device.members.device_class_raw,undefined,id);
  const deviceCastTargets = (host.contract.cast_targets ?? []).filter(c => c.target === 'ic::DeviceBase');
  assert.ok(deviceCastTargets.length > 0, 'contract must declare ic::DeviceBase cast targets');
  for (const target of deviceCastTargets) {
    const dimTypes = Object.fromEntries(target.dimensions.map(d => [d.name, d.type_name]));
    assert.equal(dimTypes.ip, 'Option(String)');
    assert.equal(dimTypes.name, 'String');
    assert.equal(dimTypes.device_id, 'ic::DeviceById');
    assert.equal(dimTypes.resource_kind, 'ic::ResourceKind');
    assert.equal(dimTypes.resource_class, 'Option(ic::ResourceClass)');
  }
  const serverDevice = host.model.datasets['ic::ServerDevice::SOURCE'];
  assert.ok(serverDevice, 'missing ic::ServerDevice::SOURCE dataset');
  const castBranch = dataset => ({
    kind: 'query',
    root: 0,
    nodes: [{ kind: 'node', index: 0, id: 'a', dataset }],
    steps: [
      { id: 'cast', kind: 'cast_as', target: 'ic::DeviceBase' },
      {
        id: 'project',
        kind: 'project',
        value: {
          kind: 'record',
          fields: {
            id: { kind: 'output', name: 'device_id' },
            name: { kind: 'output', name: 'name' },
            ip: { kind: 'output', name: 'ip' },
            kind: { kind: 'output', name: 'resource_kind' },
            class: { kind: 'output', name: 'resource_class' },
          },
        },
      },
    ],
  });
  const unionIntent = {
    kind: 'query',
    root: 0,
    nodes: [],
    branches: [castBranch(device), castBranch(serverDevice)],
    steps: [
      { id: 'order', kind: 'order_by', terms: [{ direction: 'Asc', value: { kind: 'output', name: 'name' } }] },
      { id: 'take', kind: 'take', count: 10 },
    ],
  };
  const unionEncoded = encodeIntent(unionIntent);
  const unionResult = host.model.check_type(unionIntent, unionEncoded);
  verifyReceipt(unionResult.receipt, proofTarget(unionIntent, host.model.contractId, unionEncoded));
  assert.ok(unionResult.maxRows <= 10);
  const unionFields = unionResult.element.fields;
  assert.deepEqual(Object.keys(unionFields), ['id', 'name', 'ip', 'kind', 'class']);
  assert.equal(unionFields.id.kind, 'nominal');
  assert.equal(unionFields.id.displayName, 'ic::DeviceById');
  assert.equal(unionFields.name.kind, 'scalar');
  assert.equal(unionFields.name.name, 'String');
  assert.equal(unionFields.ip.kind, 'option');
  assert.equal(unionFields.ip.inner.kind, 'scalar');
  assert.equal(unionFields.ip.inner.name, 'String');
  assert.equal(unionFields.kind.kind, 'nominal');
  assert.equal(unionFields.kind.displayName, 'ic::ResourceKind');
  assert.equal(unionFields.class.kind, 'option');
  assert.equal(unionFields.class.inner.displayName, 'ic::ResourceClass');
  assert.equal(alarm.members.resource_kind.type.inner.displayName, 'ic::ResourceKind');
  plans++;
  const requests = host.stats.requests;
  await host.close(); closed = true;
  // 模型通道关闭后，同一计划仍可绑定不同值并执行。
  database.exec('CREATE TABLE EntNetworkElementView (id TEXT, classification TEXT, name TEXT, ipAddress TEXT); INSERT INTO EntNetworkElementView VALUES (\'d1\',\'LSW\',\'Core-SW-01\',\'10.0.0.1\'), (\'d2\',\'future-device\',\'Access-SW-02\',NULL); CREATE TABLE PhysicalServerView (id TEXT, name TEXT, ipAddress TEXT); INSERT INTO PhysicalServerView VALUES (\'s1\',\'Host-01\',NULL), (\'s2\',\'Host-02\',\'10.0.1.2\'); ALTER TABLE EntNetworkElementView ADD COLUMN sn TEXT; ALTER TABLE EntNetworkElementView ADD COLUMN productName TEXT; ALTER TABLE EntNetworkElementView ADD COLUMN unifiedStatus TEXT; ALTER TABLE EntNetworkElementView ADD COLUMN manufacturer TEXT; ALTER TABLE PhysicalServerView ADD COLUMN sn TEXT; ALTER TABLE PhysicalServerView ADD COLUMN productName TEXT; ALTER TABLE PhysicalServerView ADD COLUMN unifiedStatus TEXT; ALTER TABLE PhysicalServerView ADD COLUMN manufacturer TEXT; ALTER TABLE PhysicalServerView ADD COLUMN classification TEXT; UPDATE PhysicalServerView SET classification=\'ne.category.server.rack\' WHERE id=\'s1\'; CREATE TABLE T_CURRENT_ALARM(CSN INTEGER, SEVERITY INTEGER); INSERT INTO T_CURRENT_ALARM VALUES (1,4),(2,2),(3,1),(4,3)');
  const run = (plan, parameters) => {
    const query = host.bind(plan, parameters);
    return database.prepare(query.sql).all(...query.bindings).map(row => ({ ...row }));
  };
  assert.deepEqual(run(plan, ['d1']), [{ value: 'd1' }]);
  assert.deepEqual(run(plan, ['d2']), [{ value: 'd2' }]);
  assert.deepEqual(run(plan, ['absent']), []);
  assert.deepEqual(run(constants, []), [{ value: 'd1' }]);
  assert.deepEqual(run(severityPlan,[]),['Critical','Major','Minor','Warning'].map(value=>({value})));
  assert.deepEqual(run(classificationPlan,[]),[{value:'Lsw'},{value:'Unknown'}]);
  assert.deepEqual(run(rawClassPlan,[]),[{value:'LSW'},{value:'future-device'}]);
  assert.deepEqual(run(unionResult.plan, []), [
    { id: 'd2', name: 'Access-SW-02', ip: null, kind: 'NetworkDevice', class: null },
    { id: 'd1', name: 'Core-SW-01', ip: '10.0.0.1', kind: 'NetworkDevice', class: 'NetworkSwitch' },
    { id: 's1', name: 'Host-01', ip: null, kind: 'Server', class: 'ServerRack' },
    { id: 's2', name: 'Host-02', ip: '10.0.1.2', kind: 'Server', class: null },
  ]);
  assert.equal(host.stats.requests, requests, 'execution must not call the model');
  console.log(`Passed: one artifact, ${datasets.size} knowledge datasets, ${graph.relations.length} canonical relations, codecs, ${plans} typed plans, receipts and execution after closing model`);
} finally {
  database.close();
  if (!closed) await host.close();
}
