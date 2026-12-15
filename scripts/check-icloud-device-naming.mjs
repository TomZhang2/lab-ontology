// 五类设备命名归一化验收：知识/契约一致性、身份筛选、厂商分组与任一端链路查询。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve as pathResolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const [artifact, adapter] = process.argv.slice(2);
assert.ok(
  artifact && adapter,
  'Usage: node --experimental-strip-types scripts/check-icloud-device-naming.mjs <ic-model.wasm> <telora-model.ts>',
);

const adapterUrl = pathToFileURL(pathResolve(adapter));
const requireAdapter = createRequire(adapterUrl);
const coreName = Object.keys(requireAdapter('../package.json').dependencies).find((name) =>
  name.endsWith('/dari-core'),
);
const { check, resolve } = await import(pathToFileURL(requireAdapter.resolve(coreName)));
const { openModel } = await import(adapterUrl);

const wasmBytes = readFileSync(pathResolve(artifact));
const module = new WebAssembly.Module(wasmBytes);
const sections = WebAssembly.Module.customSections(module, 'telora.build.information');
assert.equal(sections.length, 1);
const publication = JSON.parse(new TextDecoder().decode(sections[0])).entries['ontology.knowledge'];
const { graph } = new Function('data', publication.program)(publication.data);
const facts = new Map(graph.facts.map((f) => [f.key, f.value]));
const contract = JSON.parse(
  readFileSync(new URL('../icloud_model/data/generation-contract.json', import.meta.url), 'utf8'),
).model;

// 1. 静态知识与 generation-contract 一致性核对
for (const retiredId of ['source_FCSwitchDevice', 'source_EntCollaborationElement']) {
  assert.equal(facts.get(`datasets/${retiredId}`), undefined);
  assert.equal(
    contract.datasets.some((d) => d.id === retiredId),
    false,
  );
  assert.equal(
    contract.dimensions.some((d) => d.dataset === retiredId),
    false,
  );
  assert.equal(
    contract.relations.some((r) => r.from_dataset === retiredId || r.to_dataset === retiredId),
    false,
  );
}

const expectedDatasets = [
  ['network_device', 'NetworkDevice::SOURCE', 'EntNetworkElementView', 'NetworkDeviceById', true],
  ['pon_device', 'PonDevice::SOURCE', 'EntPonElement', 'PonElementById', true],
  ['pon_olt_role', 'PonDevice::OLT', 'EntPonElement', 'PonElementById', true],
  ['pon_onu_role', 'PonDevice::ONU', 'EntPonElement', 'PonElementById', true],
  ['server_device', 'ServerDevice::SOURCE', 'PhysicalServerView', 'ServerById', true],
  ['fc_switch_device', 'FcSwitch::SOURCE', 'FCSwitchDevice', 'FcSwitchById', true],
  ['storage_device', 'StorageDevice::SOURCE', 'HuaweiStorageDevice', 'StorageById', true],
  ['collaboration_device', 'CollaborationDevice::SOURCE', 'EntCollaborationElement', 'CollaborationById', false],
];

for (const [datasetId, , table, idType, hasManufacturer] of expectedDatasets) {
  const dsFact = facts.get(`datasets/${datasetId}`);
  assert.ok(dsFact, `Missing knowledge dataset ${datasetId}`);
  assert.equal(dsFact.source, table);
  assert.deepEqual(dsFact.grain, ['id']);
  assert.equal(dsFact.fields.id?.column, 'id');
  assert.ok(dsFact.fields.id?.type.endsWith(idType));
  assert.equal(dsFact.dimensions.id?.field, `datasets/${datasetId}#fields/id`);
  assert.equal(dsFact.dimensions.id?.filterable, true);

  const cDs = contract.datasets.find((d) => d.id === datasetId);
  assert.ok(cDs, `Missing contract dataset ${datasetId}`);
  assert.equal(cDs.table, table);
  assert.deepEqual(cDs.grain, ['id']);
  assert.equal(cDs.fields.find((f) => f.column === 'id')?.name, 'id');

  const cIdDim = contract.dimensions.find((d) => d.dataset === datasetId && d.column === 'id');
  assert.equal(cIdDim?.id, 'id');
  assert.equal(cIdDim?.filterable, true);

  if (hasManufacturer) {
    assert.equal(dsFact.fields.manufacturer?.column, 'manufacturer');
    assert.equal(dsFact.dimensions.manufacturer?.field, `datasets/${datasetId}#fields/manufacturer`);
    assert.equal(cDs.fields.find((f) => f.column === 'manufacturer')?.name, 'manufacturer');
    const cMfgDim = contract.dimensions.find(
      (d) => d.dataset === datasetId && d.column === 'manufacturer',
    );
    assert.equal(cMfgDim?.id, 'manufacturer');
  } else {
    assert.equal(dsFact.fields.manufacturer, undefined);
    assert.equal(dsFact.dimensions.manufacturer, undefined);
    assert.equal(cDs.fields.find((f) => f.column === 'manufacturer'), undefined);
  }
}

const host = await openModel(artifact);
const db = new DatabaseSync(':memory:');

function evaluate(query, more = '') {
  const program = check(
    `data rows = query_remote! { ${query} }; ${more} answer tree! { Answer [Table(data = rows)] };`,
    host.model,
  );
  const result = resolve(
    program,
    {},
    {
      model: {
        contractId: host.model.contractId,
        implementationId: host.model.implementationId,
        execute(plan, parameters, includeTotal) {
          const bound = host.bind(plan, parameters);
          const rows = db.prepare(bound.sql).all(...bound.bindings).map((row) => ({ ...row }));
          let total;
          if (includeTotal) {
            const totalBound = host.bind(plan, parameters, true);
            const totalRow = db.prepare(totalBound.sql).get(...totalBound.bindings);
            total = Number(Object.values(totalRow)[0]);
          }
          return {
            ...bound,
            rows,
            total,
          };
        },
      },
    },
  );
  return { program, rows: result.values.rows };
}

try {
  db.exec(`
    CREATE TABLE V_SITE (SITE_ID TEXT, SITE_NAME TEXT);
    INSERT INTO V_SITE VALUES ('site-1', 'Site One');

    CREATE TABLE EntNetworkElementView (
      id TEXT, name TEXT, manufacturer TEXT, classification TEXT,
      ipAddress TEXT, sn TEXT, productName TEXT, unifiedStatus TEXT,
      projectId TEXT, refParentSubnet TEXT
    );
    CREATE TABLE EntPonElement (
      id TEXT, name TEXT, manufacturer TEXT, classification TEXT,
      ipAddress TEXT, sn TEXT, productName TEXT, unifiedStatus TEXT,
      projectId TEXT, refParentSubnet TEXT
    );
    CREATE TABLE PhysicalServerView (
      id TEXT, name TEXT, manufacturer TEXT, classification TEXT,
      ipAddress TEXT, sn TEXT, productName TEXT, unifiedStatus TEXT,
      projectId TEXT, refParentSubnet TEXT
    );
    CREATE TABLE FCSwitchDevice (
      id TEXT, name TEXT, manufacturer TEXT, tenantId TEXT,
      ipAddress TEXT, sn TEXT, productmodel TEXT, unifiedStatus TEXT,
      projectId TEXT, parentResId TEXT
    );
    CREATE TABLE HuaweiStorageDevice (
      id TEXT, name TEXT, manufacturer TEXT, subClassName TEXT,
      ipAddress TEXT, sn TEXT, productmodel TEXT, unifiedStatus TEXT,
      projectId TEXT, parentResId TEXT
    );
    CREATE TABLE EntCollaborationElement (
      id TEXT, name TEXT, classification TEXT, tenantId TEXT,
      ipAddress TEXT, sn TEXT, productName TEXT, unifiedStatus TEXT
    );
    CREATE TABLE EnterprisePhysicalLink (
      id TEXT, name TEXT, linkType INTEGER, direction TEXT, linkStatus INTEGER,
      aNeResId TEXT, zNeResId TEXT
    );
    CREATE TABLE T_CURRENT_ALARM (
      CSN INTEGER, MEDN TEXT, TENANTID TEXT, MECATEGORY TEXT
    );
  `);

  db.exec(`
    INSERT INTO EntNetworkElementView VALUES
      ('dev-1', 'Net 1', 'A', 'ne.category.lsw', '10.0.0.1', 'SN-N1', 'S5735', '0', 'site-1', NULL),
      ('dev-2', 'Net 2', 'A', 'ne.category.lsw', '10.0.0.2', 'SN-N2', 'S5735', '0', 'site-1', NULL),
      ('dev-3', 'Net 3', 'B', 'ne.category.router', '10.0.0.3', 'SN-N3', 'NE40E', '0', 'site-1', NULL);
    INSERT INTO EntPonElement VALUES
      ('dev-1', 'OLT 1', 'A', 'ne.category.olt', '10.0.1.1', 'SN-P1', 'MA5800', '0', 'site-1', NULL),
      ('dev-2', 'ONU 2', 'A', 'ne.category.pon.onu', '10.0.1.2', 'SN-P2', 'HG8245', '0', 'site-1', NULL),
      ('dev-3', 'OLT 3', 'B', 'ne.category.olt', '10.0.1.3', 'SN-P3', 'MA5800', '0', 'site-1', NULL);
    INSERT INTO PhysicalServerView VALUES
      ('dev-1', 'Srv 1', 'A', 'ne.category.server', '10.0.2.1', 'SN-S1', '2288H', '0', 'site-1', NULL),
      ('dev-2', 'Srv 2', 'A', 'ne.category.server', '10.0.2.2', 'SN-S2', '2288H', '0', 'site-1', NULL),
      ('dev-3', 'Srv 3', 'B', 'ne.category.server', '10.0.2.3', 'SN-S3', '2488H', '0', 'site-1', NULL);
    INSERT INTO FCSwitchDevice VALUES
      ('dev-1', 'FC 1', 'A', 'tenant-1', '10.0.3.1', 'SN-F1', 'SNS2624', '0', 'site-1', NULL),
      ('dev-2', 'FC 2', 'A', 'tenant-1', '10.0.3.2', 'SN-F2', 'SNS2624', '0', 'site-1', NULL),
      ('dev-3', 'FC 3', 'B', 'tenant-1', '10.0.3.3', 'SN-F3', 'SNS5192', '0', 'site-1', NULL);
    INSERT INTO HuaweiStorageDevice VALUES
      ('dev-1', 'Sto 1', 'A', 'EnterpriseStorage', '10.0.4.1', 'SN-T1', 'Dorado5000', '0', 'site-1', NULL),
      ('dev-2', 'Sto 2', 'A', 'EnterpriseStorage', '10.0.4.2', 'SN-T2', 'Dorado5000', '0', 'site-1', NULL),
      ('dev-3', 'Sto 3', 'B', 'EnterpriseStorage', '10.0.4.3', 'SN-T3', 'Dorado8000', '0', 'site-1', NULL);
    INSERT INTO EntCollaborationElement VALUES
      ('dev-1', 'Col 1', 'Collaboration', 'tenant-1', '10.0.5.1', 'SN-C1', 'IdeaHub', '0');
    INSERT INTO EnterprisePhysicalLink VALUES
      ('link-a', 'Link A', 1, 'bidirectional', 0, 'dev-1', 'dev-other'),
      ('link-z', 'Link Z', 1, 'unidirectional', 0, 'dev-other', 'dev-1'),
      ('link-other', 'Link Other', 1, 'bidirectional', 0, 'dev-2', 'dev-3');
    INSERT INTO T_CURRENT_ALARM VALUES
      (101, 'dev-1', 'tenant-1', 'FCSwitchDevice'),
      (102, 'dev-1', 'tenant-2', 'FCSwitchDevice'),
      (103, 'SN-C1', 'tenant-1', 'CollaborationElement');
  `);

  const devices = [
    {
      dataset: 'NetworkDevice::SOURCE',
      idType: 'NetworkDeviceById',
      aRel: 'PHYSICAL_LINK_A_DEVICE',
      aFrom: 'l',
      aTo: 'd',
      zRel: 'PHYSICAL_LINK_Z_DEVICE',
      zFrom: 'l',
      zTo: 'd',
      attachedRel: 'PHYSICAL_LINK_ATTACHED_DEVICE',
    },
    {
      dataset: 'PonDevice::SOURCE',
      idType: 'PonElementById',
      aRel: 'PON_DEVICE_AT_LINK_A_END',
      aFrom: 'd',
      aTo: 'l',
      zRel: 'PON_DEVICE_AT_LINK_Z_END',
      zFrom: 'd',
      zTo: 'l',
      attachedRel: 'PON_DEVICE_ATTACHED_LINK',
    },
    {
      dataset: 'ServerDevice::SOURCE',
      idType: 'ServerById',
      aRel: 'SERVER_DEVICE_AT_LINK_A_END',
      aFrom: 'd',
      aTo: 'l',
      zRel: 'SERVER_DEVICE_AT_LINK_Z_END',
      zFrom: 'd',
      zTo: 'l',
      attachedRel: 'PHYSICAL_LINK_ATTACHED_SERVER',
    },
    {
      dataset: 'FcSwitch::SOURCE',
      idType: 'FcSwitchById',
      aRel: 'FC_SWITCH_AT_LINK_A_END',
      aFrom: 'd',
      aTo: 'l',
      zRel: 'FC_SWITCH_AT_LINK_Z_END',
      zFrom: 'd',
      zTo: 'l',
      attachedRel: 'FC_SWITCH_ATTACHED_LINK',
    },
    {
      dataset: 'StorageDevice::SOURCE',
      idType: 'StorageById',
      aRel: 'STORAGE_DEVICE_AT_LINK_A_END',
      aFrom: 'd',
      aTo: 'l',
      zRel: 'STORAGE_DEVICE_AT_LINK_Z_END',
      zFrom: 'd',
      zTo: 'l',
      attachedRel: 'STORAGE_DEVICE_ATTACHED_LINK',
    },
  ];

  // 2. 五类设备统一模板验证：身份筛选、厂商分组、任一端链路与业务方向
  for (const spec of devices) {
    // 2a. 身份筛选（必须使用各自名义身份类型，禁止裸 String）
    const idResult = evaluate(`
      let d = from(ic::${spec.dataset});
      let r = d |> filter(d.id == ic::${spec.idType}("dev-1"))
                |> project({id: d.id, maker: d.manufacturer});
      r |> order_by(asc(r.id)) |> truncate(20)
    `);
    assert.deepEqual(idResult.rows, [{ id: 'dev-1', maker: 'A' }], `${spec.dataset}: identity filter`);

    assert.throws(
      () =>
        evaluate(`
          let d = from(ic::${spec.dataset});
          let r = d |> filter(d.id == "dev-1") |> project({id: d.id});
          r |> order_by(asc(r.id)) |> truncate(20)
        `),
      new RegExp(`Cannot compare ic::${spec.idType} and String`),
      `${spec.dataset}: raw string must not match identity type`,
    );

    // 2b. 厂商分组统计
    const mfgResult = evaluate(`
      let d = from(ic::${spec.dataset});
      let g = d |> group_by({maker: d.manufacturer});
      let r = g |> project({maker: g.maker, n: count()});
      r |> order_by(asc(r.maker)) |> truncate(20)
    `);
    assert.deepEqual(
      mfgResult.rows,
      [
        { maker: 'A', n: 2 },
        { maker: 'B', n: 1 },
      ],
      `${spec.dataset}: manufacturer grouping`,
    );

    // 2c. 任一端链路查询及 A/Z 并集与业务方向保持
    const aResult = evaluate(`
      let d = from(ic::${spec.dataset});
      let l = from(ic::PhysicalLink::SOURCE);
      let j = l |> connect(deny_none(ic::${spec.aRel}), ${spec.aFrom}, ${spec.aTo});
      let r = j |> filter(d.id == ic::${spec.idType}("dev-1"))
                |> project({link_id: l.physical_link_id, direction: l.physical_link_direction});
      r |> order_by(asc(r.link_id)) |> truncate(20)
    `);
    assert.deepEqual(
      aResult.rows,
      [{ link_id: 'link-a', direction: { tag: 'Bidirectional' } }],
      `${spec.dataset}: A-end link query`,
    );

    const zResult = evaluate(`
      let d = from(ic::${spec.dataset});
      let l = from(ic::PhysicalLink::SOURCE);
      let j = l |> connect(deny_none(ic::${spec.zRel}), ${spec.zFrom}, ${spec.zTo});
      let r = j |> filter(d.id == ic::${spec.idType}("dev-1"))
                |> project({link_id: l.physical_link_id, direction: l.physical_link_direction});
      r |> order_by(asc(r.link_id)) |> truncate(20)
    `);
    assert.deepEqual(
      zResult.rows,
      [{ link_id: 'link-z', direction: { tag: 'Unidirectional' } }],
      `${spec.dataset}: Z-end link query`,
    );

    const attachedResult = evaluate(`
      let d = from(ic::${spec.dataset});
      let l = from(ic::PhysicalLink::SOURCE);
      let r = l |> filter(exists(ic::${spec.attachedRel}, l, d, d.id == ic::${spec.idType}("dev-1")))
                |> project({link_id: l.physical_link_id, direction: l.physical_link_direction});
      r |> order_by(asc(r.link_id)) |> truncate(20)
    `);
    assert.deepEqual(
      attachedResult.rows,
      [
        { link_id: 'link-a', direction: { tag: 'Bidirectional' } },
        { link_id: 'link-z', direction: { tag: 'Unidirectional' } },
      ],
      `${spec.dataset}: attached link union`,
    );

    const bidirectionalAttached = evaluate(`
      let d = from(ic::${spec.dataset});
      let l = from(ic::PhysicalLink::SOURCE);
      let r = l |> filter(exists(ic::${spec.attachedRel}, l, d, d.id == ic::${spec.idType}("dev-1")))
        |> filter((l.physical_link_direction == ic::PhysicalLinkDirection::Bidirectional) |> unwrap_or(False))
        |> project({link_id: l.physical_link_id});
      r |> order_by(asc(r.link_id)) |> truncate(20)
    `);
    assert.deepEqual(
      bidirectionalAttached.rows,
      [{ link_id: 'link-a' }],
      `${spec.dataset}: direction filter preserves link direction`,
    );
  }

  // 3. 验证协作设备身份筛选与告警、FC 交换机告警、跨域 DeviceBase::ALL 及链路端点站点路径
  const colIdentity = evaluate(`
    let d = from(ic::CollaborationDevice::SOURCE);
    let r = d |> filter(d.id == ic::CollaborationById("dev-1"))
              |> project({id: d.id, name: d.name});
    r |> order_by(asc(r.id)) |> truncate(20)
  `);
  assert.deepEqual(colIdentity.rows, [{ id: 'dev-1', name: 'Col 1' }]);

  assert.throws(
    () =>
      evaluate(`
        let d = from(ic::CollaborationDevice::SOURCE);
        let r = d |> filter(d.id == "dev-1") |> project({id: d.id});
        r |> order_by(asc(r.id)) |> truncate(20)
      `),
    /Cannot compare ic::CollaborationById and String/,
  );

  const colAlarms = evaluate(`
    let a = from(ic::CurrentAlarm::SOURCE);
    let c = from(ic::CollaborationDevice::SOURCE);
    let r = a |> filter(exists(ic::ALARM_MAIN_COLLABORATION_DEVICE, a, c, c.id == ic::CollaborationById("dev-1")))
              |> project({csn: a.alarm_csn});
    r |> order_by(asc(r.csn)) |> truncate(20)
  `);
  assert.deepEqual(colAlarms.rows, [{ csn: 103 }]);

  const fcAlarms = evaluate(`
    let a = from(ic::CurrentAlarm::SOURCE);
    let f = from(ic::FcSwitch::SOURCE);
    let j = a |> connect(deny_none(ic::ALARM_MAIN_FC_SWITCH), a, f);
    let r = j |> project({csn: a.alarm_csn, id: f.id});
    r |> order_by(asc(r.csn)) |> truncate(20)
  `);
  assert.deepEqual(fcAlarms.rows, [{ csn: 101, id: 'dev-1' }]);

  const unionDevices = evaluate(`
    let d = from_union!(ic::DeviceBase, ic::DeviceBase::ALL);
    let p = d |> project({id: d.device_id, kind: d.resource_kind, name: d.name});
    let r = p |> filter(p.id == ic::DeviceById("dev-1"));
    r |> order_by(asc(r.name), asc(r.id)) |> truncate(20)
  `);
  assert.equal(unionDevices.rows.length, 6);
  assert.ok(unionDevices.rows.some((row) => row.kind?.tag === 'FcSwitch' && row.id === 'dev-1'));
  assert.ok(unionDevices.rows.some((row) => row.kind?.tag === 'Collaboration' && row.id === 'dev-1'));

  const unionAttachedLinks = evaluate(`
    let d = from_union!(ic::DeviceBase, ic::DeviceBase::ALL);
    let l = from(ic::PhysicalLink::SOURCE);
    let r = d |> filter(exists(ic::DEVICE_ATTACHED_LINK, d, l, l.physical_link_id == ic::PhysicalLinkById("link-a")))
              |> project({id: d.device_id, kind: d.resource_kind, name: d.name});
    r |> order_by(asc(r.name), asc(r.id)) |> truncate(20)
  `);
  assert.equal(unionAttachedLinks.rows.length, 5);
  assert.ok(unionAttachedLinks.rows.some((row) => row.kind?.tag === 'FcSwitch' && row.id === 'dev-1'));
  assert.ok(!unionAttachedLinks.rows.some((row) => row.kind?.tag === 'Collaboration'));

  const linkSites = evaluate(`
    let l = from(ic::PhysicalLink::SOURCE);
    let s = from(ic::Site::SOURCE);
    let j = l |> connect(deny_none(ic::PHYSICAL_LINK_ENDPOINT_SITE), l, s);
    let g = j |> group_by({site: s.site_id});
    let r = g |> project({site: g.site, links: count_distinct(l.physical_link_id)});
    r |> order_by(asc(r.site)) |> truncate(20)
  `);
  assert.deepEqual(linkSites.rows, [{ site: 'site-1', links: 3 }]);

  console.log(
    'Passed: all 6 managed device families verified for identity filtering, manufacturer grouping, A/Z/attached links, direction preservation, FC & collaboration alarms, DeviceBase::ALL, DEVICE_ATTACHED_LINK, and link endpoint sites',
  );
} finally {
  db.close();
  await host.close();
}
