import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const module = new WebAssembly.Module(readFileSync(process.argv[2]));
const sections = WebAssembly.Module.customSections(module, 'telora.build.information');
assert.equal(sections.length, 1);
const publication = JSON.parse(new TextDecoder().decode(sections[0])).entries['ontology.knowledge'];
const {graph} = new Function('data', publication.program)(publication.data);
const facts = new Map([...graph.facts, ...graph.relations].map(f => [f.key, f.value]));
const datasets = [...facts].filter(([key]) => key.startsWith('datasets/'));
const generation = JSON.parse(readFileSync(new URL('../data/generation-contract.json', import.meta.url))).model;
const catalog = JSON.parse(readFileSync(new URL('../data/source_catalog.json', import.meta.url)));
const tables = new Set(datasets.map(([, dataset]) => dataset.source));
assert.deepEqual(new Set(datasets.map(([key]) => key)),
  new Set(generation.datasets.map(({id}) => 'datasets/' + encodeURIComponent(id))));
assert.deepEqual(tables, new Set(catalog.datasets.map(d => d.table)));
for (const table of ['TBL_TERMINAL_INFO', 'PonDeviceOnlineKPI', 'LinkOnlineKPI']) {
  assert(!tables.has(table), `Retired physical source is still published: ${table}`);
}
for (const table of ['EntTerminalElement', 'DeviceOnlineKPI', 'PonDeviceKPI']) {
  assert(tables.has(table), `Missing active physical source: ${table}`);
}
const resolve = ref => {
  const [root, suffix] = ref.split('#');
  return suffix ? suffix.split('/').map(decodeURIComponent).reduce((value, key) => value?.[key], facts.get(root)) : facts.get(root);
};
for (const [id, dataset] of datasets) {
  assert.ok(dataset.subjects?.length, `${id}: missing conceptual subject`);
  assert.ok(dataset.props?.length, `${id}: missing queryable properties`);
  for (const subject of dataset.subjects) {
    assert.ok(resolve(subject.entity), `${id}: unknown subject entity`);
    assert.ok(resolve(subject.field), `${id}: unknown subject field`);
  }
  for (const prop of dataset.props) {
    assert.ok(resolve(prop.field), `${id}: unknown property field`);
    for (const ref of [...prop.dimensions, ...prop.measures, ...prop.counters]) {
      assert.ok(resolve(ref), `${id}: unknown property query address ${ref}`);
    }
  }
}
const device = facts.get('datasets/device_kpi');
for (const [id, dataset] of datasets) {
  const counters = dataset.props.flatMap(prop => prop.counters);
  if (id === "datasets/frame") {
    assert.deepEqual(dataset.grain, ["frame_dn"]);
    assert.equal(counters.length, 0);
  } else {
    assert(counters.length, `${id}: missing declared inventory or sample counter`);
  }
  for (const [name, dimension] of Object.entries(dataset.dimensions)) {
    assert.equal(typeof dimension.groupable, 'boolean', `${id}/${name}: missing grouping capability`);
    if (dimension.groupable) assert(dimension.projectable && dimension.authorized, `${id}/${name}: grouping cannot expand projection`);
  }
}
assert.deepEqual(facts.get('datasets/source_EnterpriseOpticalModule').grain, ['id']);
assert.deepEqual(facts.get('datasets/source_SYS_StorageDisk').grain, ['raw_id']);
assert.deepEqual(facts.get('datasets/onu_kpi').grain,['res_id','ts']);
assert.equal(facts.get('datasets/network_device').dimensions.device_name.groupable, false);
assert.equal(facts.get('datasets/network_device').dimensions.device_class.groupable, true);
assert.equal(device.dimensions.device_cpu_sample.groupable, false);
assert.deepEqual(device.subjects.map(s => s.entity), ['entities/Device']);
assert.ok(device.props.find(p => p.name === 'cpu_usage').measures.includes('datasets/device_kpi#measures/cpu_usage'));
// An SSID sample has a Device reference; that does not make its measures Device properties.
assert.deepEqual(facts.get('datasets/ap_radio_ssid_kpi').subjects.map(s => s.entity), ['entities/Ssid']);
assert.deepEqual(new Set(facts.get('datasets/source_StorageDeviceKPI').subjects.map(s => s.entity)), new Set(['entities/StorageDevice', 'entities/FcSwitch']));
assert.ok(facts.get('datasets/current_alarm').props.some(p => p.counters.includes('datasets/current_alarm#measures/alarm_count')));
const severity = facts.get('datasets/current_alarm').props.find(p => p.name === 'severity');
assert.ok(severity?.types.some(type => type.includes('AlarmSeverity')), 'enum property must retain its logical value type');
console.log('Passed: all IC conceptual subjects, property/query mappings, counters, enum types and multiple subjects');

// Author-facing field types survive lowering; physical representations remain explicit.
const cpu = device.fields.cpu_usage;
assert(cpu.type.endsWith('CpuUtilization'));
assert.equal(cpu.storage_type, 'Float');
assert.deepEqual(cpu.unit, {symbol:'%', quantity:'ratio', scale:0.01});
assert.equal(device.dimensions.device_cpu_sample.type, cpu.type);
assert(facts.get('datasets/network_device').fields.id.type.endsWith('NetworkDeviceById'));
assert.equal(facts.get('datasets/network_device').fields.id.storage_type, 'String');
assert(facts.get('datasets/network_device').fields.tenant_id.type.startsWith('Reference('));
assert(facts.get('datasets/network_device').fields.tenant_id.roles.includes('Reference'));
assert(facts.get('datasets/tenant').fields.name.roles.includes('Appellation'));
assert(facts.get('datasets/network_device').fields.classification.roles.includes('Classification'));
for (const [,dataset] of datasets) for (const field of Object.values(dataset.fields)) {
  assert.equal(typeof field.storage_type, 'string');
  assert.equal(new Set(field.roles).size, field.roles.length);
}
const relationValues = graph.relations.map(r=>r.value);
assert.deepEqual(new Set(relationValues.map(({relation}) => relation)),
  new Set([
    ...generation.relations.map(({id}) => id),
    'pon_onu_belongs_to_tenant', 'pon_olt_belongs_to_tenant',
    'alarm_main_network_device', 'alarm_main_server_device', 'alarm_main_storage_device',
    'alarm_main_pon_device', 'alarm_main_fc_switch', 'alarm_main_collaboration_device'
  ]));
for(const domain of ['network', 'server', 'storage']){
  const key=facts.get('relations/alarm_main_'+domain+'_device').key;
  assert.equal(key.op, 'prefer');
  assert.equal(key.inputs.length, 2);
  assert(key.inputs.every(branch=>branch.op==='and' && branch.inputs.length===2));
}
const names=relationValues.flatMap(r=>r.source_names ?? []);
assert(names.includes('source_HuaweiStorageDeviceAssociationSYS_Controller'));
assert(names.includes('source_EntNetworkElementView_NetworkDeviceKPI'));
assert(names.includes('source_EntNetworkElement_X_SITE_VIEW'));
assert(!graph.relations.some(r=>names.includes(r.value.relation)),'Provenance names must not create extra query paths');
const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
function reverseKey(k) {return k.op==='eq'?{...k,from:k.to,to:k.from}:{...k,inputs:k.inputs.map(reverseKey)};}
const edges=new Set();
for(const relation of relationValues){
  const {relation:id,source_names,...forward}=relation;
  const backward={...forward,from_dataset:forward.to_dataset,to_dataset:forward.from_dataset,from_role:forward.to_role,to_role:forward.from_role,
    cardinality:{from:forward.cardinality.to,to:forward.cardinality.from},key:reverseKey(forward.key)};
  const identity=[canonical(forward),canonical(backward)].sort()[0];
  assert(!edges.has(identity),'Duplicate forward/reverse relation '+id);
  edges.add(identity);
}
const deviceClasses = facts.get('datasets/network_device').dimensions.device_class.canonical_values;
assert.equal(deviceClasses.find(value => value.id === 'Lsw')?.wires.length, 2,
  'Switch classification must publish both source values');
console.log('Passed: logical/storage type publication, role coverage, inherited units, classification mappings, canonical relations and source provenance');

assert.deepEqual(device.measures.cpu_usage.origin, ['datasets/device_kpi#dimensions/device_cpu_sample']);
assert.deepEqual(facts.get('datasets/interface_kpi').measures.interface_rx_rate.origin,
  ['datasets/interface_kpi#dimensions/if_hc_in_octets_speed']);
assert.deepEqual(facts.get('datasets/network_device').dimensions.device_class.origin,
  ['datasets/network_device#dimensions/device_class_raw']);
assert.deepEqual(facts.get('datasets/current_alarm').measures.weighted_severe_alarm_score.origin,
  ['datasets/current_alarm#measures/critical_or_major_alarm_count', 'datasets/current_alarm#measures/critical_alarm_count']);
assert.equal(device.dimensions.device_cpu_sample.origin, undefined);

const alarms = facts.get('datasets/current_alarm');
assert.equal(alarms.dimensions.res_id.groupable, true);
assert.equal(alarms.measures.alarm_device_reference_count.aggregate, 'CountDistinct');

const serverDisk = facts.get('datasets/source_PhysicalServerDisk');
assert.deepEqual(serverDisk.fields.capacity.unit, {symbol: 'MB', quantity: 'data_size', scale: 1000000});
assert.ok(serverDisk.dimensions.capacity.names?.includes('服务器硬盘容量'));
assert.ok(serverDisk.dimensions.capacity.doc?.includes('-1 表示缺失'));
assert.ok(facts.get('datasets/current_alarm').measures.alarm_device_reference_count.doc?.includes('MEDN'));
assert.ok(facts.get('datasets/source_PonDeviceKPI').measures.pon_device_unreachable_rate_avg.doc?.includes('非空采样值'));
assert.deepEqual(serverDisk.fields.remaining_lifespan.unit, {symbol: '%', quantity: 'ratio', scale: 0.01});
assert.deepEqual(facts.get('datasets/source_SYS_BackupPower').fields.remain_life_days.unit, {symbol: 'day', quantity: 'time', scale: 86400});
for (const dataset of ['onu_kpi', 'pon_port_kpi']) {
  for (const field of ['if_hc_in_octets_speed', 'if_hc_out_octets_speed']) {
    assert.deepEqual(facts.get('datasets/' + dataset).fields[field].unit, {symbol: 'byte/s', quantity: 'data_rate', scale: 1});
  }
}
const unitOf = (dataset, field) => facts.get('datasets/' + dataset).fields[field].unit;
for (const field of ['if_hc_in_octets_speed', 'if_hc_out_octets_speed']) {
  assert.deepEqual(unitOf('interface_kpi', field), {symbol: 'byte/s', quantity: 'data_rate', scale: 1});
}
for (const field of ['if_in_band_rate', 'if_out_band_rate']) {
  assert.deepEqual(unitOf('pon_port_kpi', field), {symbol: '%', quantity: 'ratio', scale: 0.01});
}
assert.deepEqual(unitOf('source_PhysicalServerProcessor', 'frequency'), {symbol: 'Hz', quantity: 'frequency', scale: 1});
for (const field of ['avgreadiosize', 'avgwriteiosize']) {
  assert.deepEqual(unitOf('source_StorageHardDriveKPI', field), {symbol: 'KB', quantity: 'data_size', scale: 1000});
}
