import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const module = new WebAssembly.Module(readFileSync(process.argv[2]));
const sections = WebAssembly.Module.customSections(module, 'telora.build.information');
assert.equal(sections.length, 1);
const publication = JSON.parse(new TextDecoder().decode(sections[0])).entries['ontology.knowledge'];
const {graph, vocabulary} = new Function('data', publication.program)(publication.data);
const vocabByKey = new Map(vocabulary.map(entry => [entry.key, entry]));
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

const assertEnumDimensionAliases = (dataset, dimId, expectedEntries) => {
  const dimension = facts.get('datasets/' + dataset).dimensions[dimId];
  assert.equal(dimension.groupable, true, `${dataset}.${dimId}: must be groupable`);
  for (const [id, wire, cnAlias] of expectedEntries) {
    const member = dimension.canonical_values.find(v => v.id === id);
    assert.ok(member, `${dataset}.${dimId}: missing canonical value ${id}`);
    assert.ok(member.wires.some(w => w.Text === wire), `${dataset}.${dimId}.${id}: missing wire ${wire}`);
    const vocabEntry = vocabByKey.get(`${dimension.type}#values/${id}`);
    assert.ok(vocabEntry?.aliases.includes(cnAlias), `${dataset}.${dimId}.${id}: missing Chinese alias ${cnAlias}`);
  }
};

assertEnumDimensionAliases('network_slot', 'function_type', [
  ['Fan', 'FAN', '风扇'],
  ['Pwr', 'PWR', '电源'],
  ['Other', 'OTHER', '其他'],
]);

assertEnumDimensionAliases('source_SYS_Chassis', 'model', [
  ['DiskEnclosure4uSas75', '39', '4U 12Gbit/s SAS 75盘位 3.5英寸硬盘框'],
  ['DiskEnclosure2uSas25', '67', '2U SAS 25盘位 2.5英寸硬盘框'],
  ['DiskEnclosure4uSas24', '69', '4U SAS 24盘位 3.5英寸硬盘框'],
  ['FourControllerEnclosure4u', '112', '4U 四控控制框'],
]);

const systemPowerAliases = vocabByKey.get('datasets/server_kpi#measures/server_system_power')?.aliases ?? [];
const averagePowerAliases = vocabByKey.get('datasets/server_kpi#measures/server_average_power')?.aliases ?? [];
const peakPowerAliases = vocabByKey.get('datasets/server_kpi#measures/server_peak_power')?.aliases ?? [];
assert.ok(systemPowerAliases.includes('服务器设备功率'));
assert.ok(averagePowerAliases.includes('服务器平均功率'));
assert.ok(!averagePowerAliases.includes('设备功率') && !averagePowerAliases.includes('服务器设备功率'));
assert.ok(peakPowerAliases.includes('服务器峰值功率'));
assert.ok(!peakPowerAliases.includes('设备功率') && !peakPowerAliases.includes('服务器设备功率'));

const daughterCardVocab = vocabByKey.get('datasets/network_slot#dimensions/slot_is_daughter_card');
assert.ok(daughterCardVocab?.aliases.includes('是否子卡'));
assert.ok(!daughterCardVocab?.aliases.includes('子卡'));
assert.ok(!daughterCardVocab?.aliases.includes('单板'));
assert.ok(daughterCardVocab?.doc.includes('槽位单板与子卡'));
assert.equal(facts.get('datasets/network_slot').fields.is_daughter_card.nullable, true);
const slotCardDim = facts.get('datasets/network_slot').dimensions.slot_is_daughter_card;
assert.equal(slotCardDim.canonical_values.find(v => v.id === 'DaughterCard')?.wires.some(w => w.Bool === true), true);
assert.equal(slotCardDim.canonical_values.find(v => v.id === 'MainBoard')?.wires.some(w => w.Bool === false), true);
assert.ok(vocabByKey.get(`${slotCardDim.type}#values/DaughterCard`)?.aliases.includes('子卡'));
assert.ok(vocabByKey.get(`${slotCardDim.type}#values/MainBoard`)?.aliases.includes('槽位单板'));

const functionTypeVocab = vocabByKey.get('datasets/network_slot#dimensions/function_type');
assert.ok(functionTypeVocab?.aliases.includes('插槽功能类型'));
assert.ok(!functionTypeVocab?.aliases.includes('功能类型'));

const ratedPowerVocab = vocabByKey.get('datasets/server_psu#dimensions/rated_power');
assert.ok(ratedPowerVocab?.aliases.includes('额定功率'));
assert.ok(!ratedPowerVocab?.aliases.includes('电源功率'));
assert.deepEqual(facts.get('datasets/server_psu').fields.rated_power.unit, {symbol: 'W', quantity: 'power', scale: 1});

assertEnumDimensionAliases('network_device', 'unified_status', [
  ['Normal', '0', '正常'],
  ['Offline', '1', '离线'],
  ['Offline', '3', '离线'],
  ['Alarm', '2', '告警'],
  ['Unregistered', '4', '未上线'],
]);

assertEnumDimensionAliases('server_psu', 'work_mode', [
  ['Active', 'Active', '激活电源'],
  ['Standby', 'Backup', '备电'],
]);
const workModeDim = facts.get('datasets/server_psu').dimensions.work_mode;
assert.ok(!vocabByKey.get(`${workModeDim.type}#values/Unknown`)?.aliases.includes('未知'));

const terminalStatusDim = facts.get('datasets/source_EntTerminalElement').dimensions.status;
assert.equal(terminalStatusDim.groupable, true);
for (const [id, wire, cnAlias] of [
  ['Unknown', 99, '未知'],
  ['Unregistered', 0, '未上线'],
  ['Online', 1, '在线'],
  ['Offline', -1, '离线'],
]) {
  const member = terminalStatusDim.canonical_values.find(v => v.id === id);
  assert.ok(member, `terminal.status: missing ${id}`);
  assert.ok(member.wires.some(w => w.Int === wire), `terminal.status.${id}: missing wire ${wire}`);
  const vocabEntry = vocabByKey.get(`${terminalStatusDim.type}#values/${id}`);
  assert.ok(vocabEntry?.aliases.includes(cnAlias), `terminal.status.${id}: missing Chinese alias ${cnAlias}`);
}
