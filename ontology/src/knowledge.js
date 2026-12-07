// Static ontology knowledge builder. Execute with new Function('data', source).
'use strict';
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
const json = value => JSON.stringify(canonical(value));
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const address = (root, id) => `${root}/${encode(id)}`;
const member = (dataset, kind, id) => `${address('datasets', dataset)}#${kind}/${encode(id)}`;
// Synchronous SHA-256 keeps the model program independent of host imports.
const constants = [], initial = [];
for (let n = 2; constants.length < 64; n++) {
  let prime = true;
  for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
  if (prime) {
    if (initial.length < 8) initial.push((Math.sqrt(n) % 1 * 2 ** 32) | 0);
    constants.push((Math.cbrt(n) % 1 * 2 ** 32) | 0);
  }
}
const rotate = (x, n) => (x >>> n) | (x << (32 - n));
function sha256(text) {
  const bytes = new TextEncoder().encode(text), length = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(length); padded.set(bytes); padded[bytes.length] = 128;
  const view = new DataView(padded.buffer);
  view.setUint32(length - 8, Math.floor(bytes.length / 2 ** 29)); view.setUint32(length - 4, bytes.length * 8 >>> 0);
  const hash = [...initial], words = new Int32Array(64);
  for (let offset = 0; offset < length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getInt32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = words[i - 15], b = words[i - 2];
      words[i] = words[i - 16] + (rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3)) + words[i - 7] + (rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const t1 = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + constants[i] + words[i];
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g; g = f; f = e; e = d + t1 | 0; d = c; c = b; b = a; a = t1 + t2 | 0;
    }
    for (const [i, value] of [a, b, c, d, e, f, g, h].entries()) hash[i] = hash[i] + value | 0;
  }
  return hash.map(value => (value >>> 0).toString(16).padStart(8, '0')).join('');
}
function initialize(revision) { return { revision, facts: new Map(), types: new Map(), fieldTypes: new Map(), pendingTypes: [], memberDescriptions: [] }; }
function merge(state, key, value, references = []) {
  const previous = state.facts.get(key);
  if (previous) {
    Object.assign(previous.value, value);
    for (const ref of references) previous.references.add(ref);
  } else state.facts.set(key, { key, value, references: new Set(references) });
}
function typeref(state, id) {
  const info = state.fieldTypes.get(id);
  return info.text;
}
function typerefs(state, id) {
  const info = state.fieldTypes.get(id);
  return info.references;
}
const column = (s, c) => ({ ...c, type: typeref(s, c.type), ...(c.storage_type ? {storage_type: typeref(s, c.storage_type)} : {}) });
function expression(s, e) {
  if (e.op === 'column') return { ...e, input: column(s, e.input) };
  if (e.op === 'identity') return { ...e, column: column(s, e.column), parts: e.parts.map(c => column(s, c)) };
  if (e.op === 'rate') return { ...e, amount: expression(s, e.amount), duration: expression(s, e.duration) };
  return { ...e, input: expression(s, e.input) };
}
function types(s, items) {
  for (const t of items) s.types.set(t.id, t);
  s.pendingTypes = items;
}
function field_types(s, items) {
  for (const info of items) s.fieldTypes.set(info.id, info);
  for (const t of s.pendingTypes) if (!t.inline) merge(s, address('types', t.id), {
    name: t.name, kind: t.kind, ...(t.unit == null ? {} : {unit: t.unit}), ...(t.calculations == null ? {} : {calculations: t.calculations.allowed}), reverse_references: t.reverse_references === true && t.variants.length > 0 && t.variants.every(v => v.payload === null), representation: t.representation === null ? null : typeref(s, t.representation),
    arguments: t.arguments.map(x => typeref(s, x)), field_types: t.field_types.map(c => column(s, c)),
    variants: t.variants.map(v => v.payload === null ? { ...v } : { ...v, payload: typeref(s, v.payload) }),
  }, t.dependencies.flatMap(x => typerefs(s, x)));
}
function binding(s, dataset, b) {
  const definition = { ...b.group };
  if (Object.hasOwn(definition, 'type')) definition.type = typeref(s, definition.type);
  if (Object.hasOwn(definition, 'entity')) definition.entity = address('entities', definition.entity);
  const group = address(b.group_kind, sha256(json(definition)));
  const key = member(dataset, 'bindings', json(Object.fromEntries(b.members.map(m => [m.local, m.publish]))));
  const refs = b.types.flatMap(x => typerefs(s, x));
  merge(s, group, definition, refs);
  merge(s, key, { group, members: b.members.map(m => ({ ...m, type: typeref(s, m.type), input: expression(s, m.input) })) }, [group, ...refs]);
  for (const m of b.members) merge(s, member(dataset, m.aggregate === null ? 'dimensions' : 'measures', m.publish),
    { binding: key, group, local: m.local, type: typeref(s, m.type) }, [key, group, ...typerefs(s, m.type)]);
}
function domain(s, dataset, b) {
  const definition = { ...b.definition, type: typeref(s, b.definition.type), wire: typeref(s, b.definition.wire) };
  const group = address('dimension_groups', sha256(json(definition))), key = member(dataset, 'bindings', json(['domain', b.id]));
  if (typerefs(s, b.definition.type).includes(typeref(s, b.definition.type))) {
    const type = s.types.get(b.definition.type);
    for (const v of type?.variants || []) if (v.payload === null) merge(s, `${typeref(s, b.definition.type)}#values/${encode(v.name)}`,
      { label: v.names?.[0] || v.name, names: v.names || [] }, typerefs(s, b.definition.type));
    merge(s, typeref(s, b.definition.type), { canonical_order: b.definition.order,
      reverse_references: type?.reverse_references === true && type.variants.length > 0 });
  }
  merge(s, group, definition, [...typerefs(s, b.definition.type), ...typerefs(s, b.definition.wire)]);
  merge(s, key, { group, input: expression(s, b.input), publish: b.id, nullable: b.nullable, projectable: b.projectable, filters: b.filters }, [group]);
  merge(s, member(dataset, 'dimensions', b.id), { binding: key, group, type: typeref(s, b.definition.type) }, [key, group, ...typerefs(s, b.definition.type)]);
}
function sample(s, dataset, b) {
  const definition = { ...b.definition, type: typeref(s, b.definition.type), mean_type: typeref(s, b.definition.mean_type) };
  const group = address('measure_groups', sha256(json(definition))), key = member(dataset, 'bindings', json(['sample', b.names]));
  const field = member(dataset, 'fields', b.field);
  merge(s, group, definition, typerefs(s, b.definition.type));
  merge(s, key, { group, field, nullable: b.nullable, names: b.names }, [group, field]);
  for (const n of b.names) merge(s, member(dataset, 'measures', n.publish),
    { binding: key, group, statistic: n.statistic, type: typeref(s, n.statistic === 'Mean' ? b.definition.mean_type : b.definition.type) }, [key, group, ...typerefs(s, n.statistic === 'Mean' ? b.definition.mean_type : b.definition.type)]);
}
function entity(s, r) {
  const key = address('entities', r.entity);
  const identities = s.facts.get(key)?.value.identities || [];
  merge(s, key, { identities: [...new Set([...identities, typeref(s, r.identity)])] }, typerefs(s, r.identity));
}
function dataset(s, d) {
  const subjects = (d.subjects ?? []).map(subject => ({ entity: address('entities', subject.entity), field: member(d.id, 'fields', subject.field) }));
  for (const subject of subjects) if (!s.facts.has(subject.entity)) merge(s, subject.entity, {identities: []});
  merge(s, address('datasets', d.id), { source: d.source, grain: d.grain, group_identity: d.group_identity ?? null, kind: d.kind, scope: d.scope, clock: d.clock, references: d.references ?? [], ...(subjects.length ? {subjects} : {}) }, subjects.map(subject => subject.entity));
  if (d.description) merge(s, address('datasets', d.id), {names: [d.description.label], doc: d.description.summary});
  for (const r of d.roles) {
    merge(s, member(d.id, 'roles', r.id), { entity: address('entities', r.entity), identity: typeref(s, r.identity), optional: r.optional,
      parts: r.parts.map(p => ({ ...p, type: typeref(s, p.type), raw: p.raw === null ? null : typeref(s, p.raw) })) },
    [address('entities', r.entity), ...typerefs(s, r.identity), ...r.parts.flatMap(p => [...typerefs(s, p.type), ...(p.raw === null ? [] : typerefs(s, p.raw))])]);
  }
  for (const f of d.fields) {
    const { name, ...value } = f;
    const validCount = f.valid_count ? member(d.id, 'fields', f.valid_count) : null;
    merge(s, member(d.id, 'fields', name), column(s, {...value, valid_count: validCount}), [...typerefs(s, f.type), ...(validCount ? [validCount] : [])]);
    if (f.time !== null) merge(s, member(d.id, 'time_roles', name), { field: member(d.id, 'fields', name), encoding: f.time.encoding,
      semantics: f.time.semantics, authoritative: d.clock === name }, [member(d.id, 'fields', name)]);
  }
  for (const b of d.bindings) binding(s, d.id, b);
  for (const b of d.domains) domain(s, d.id, b);
  for (const b of d.samples) sample(s, d.id, b);
  s.memberDescriptions.push({ dataset: d.id, texts: d.member_texts ?? [], aliases: d.member_aliases ?? [] });
}
// capabilities 阶段才创建计数类度量，成员文本与别名在全部事实建立后统一写入。
function applyMemberDescriptions(s) {
  for (const {dataset, texts, aliases} of s.memberDescriptions) {
    for (const entry of texts) {
      const category = entry.kind === 'Measure' ? 'measures' : 'dimensions';
      const value = s.facts.get(member(dataset, category, entry.id))?.value;
      if (value) {
        value.names = [...(value.names ?? []), entry.text.label];
        value.doc = [value.doc, entry.text.summary].filter(Boolean).join('\n');
      }
    }
    for (const entry of aliases) {
      const category = entry.kind === 'Measure' ? 'measures' : 'dimensions';
      const value = s.facts.get(member(dataset, category, entry.id))?.value;
      if (value) value.names = [...(value.names ?? []), entry.label];
    }
  }
}
function relationkey(from, to, key) {
  return key.op === 'eq' ? { ...key, from: member(from, 'fields', key.from), to: member(to, 'fields', key.to) }
    : { ...key, inputs: key.inputs.map(k => relationkey(from, to, k)) };
}
function relationfields(from, to, key) {
  return key.op === 'eq' ? [member(from, 'fields', key.from), member(to, 'fields', key.to)] : key.inputs.flatMap(k => relationfields(from, to, k));
}
function capabilities(s, c) {
  for (const d of c.dimensions) {
    const { id, dataset, ...value } = d, field = member(dataset, 'fields', d.field);
    merge(s, member(dataset, 'dimensions', id), { ...value, field }, [field]);
  }
  for (const m of c.measures) {
    const { id, dataset, ...value } = m, field = member(dataset, 'fields', m.anchor_field);
    const validCount = m.statistics?.valid_count ? member(dataset, 'fields', m.statistics.valid_count) : null;
    const observationCount = m.observation_count ? member(dataset, 'measures', m.observation_count) : null;
    const statistics = m.statistics ? {...m.statistics, valid_count: validCount} : null;
    merge(s, member(dataset, 'measures', id), { ...value, statistics, observation_count: observationCount, anchor_field: field }, [field,
      ...(validCount ? [validCount] : []), ...(observationCount ? [observationCount] : []),
      ...(m.computed === null ? [] : [member(dataset, 'measures', m.computed.left), member(dataset, 'measures', m.computed.right)])]);
  }
  for (const r of c.relations) merge(s, address('relations', r.id), { from_dataset: address('datasets', r.from_dataset), to_dataset: address('datasets', r.to_dataset),
    cardinality: r.cardinality, key: relationkey(r.from_dataset, r.to_dataset, r.key), guard: r.guard },
    [address('datasets', r.from_dataset), address('datasets', r.to_dataset), ...relationfields(r.from_dataset, r.to_dataset, r.key)]);
  for (const l of c.links) merge(s, member(l.hub, 'business_links', l.id), { hub: address('datasets', l.hub), participant: address('datasets', l.participant),
    a_relation: address('relations', l.a_relation), z_relation: address('relations', l.z_relation), direction: l.direction, guard: l.guard },
    [address('datasets', l.hub), address('datasets', l.participant), address('relations', l.a_relation), address('relations', l.z_relation)]);
}
const endpoint = p => member(p.dataset, 'roles', p.role);
function relations(s, r) {
  for (const v of r.relations) {
    const from = endpoint(v.from), to = endpoint(v.to);
    merge(s, address('relations', v.id), { from_role: from, to_role: to, source_names: v.source_names ?? [] }, [from, to]);
  }
  for (const a of r.alternatives) {
    const choices = a.choices.map(c => ({ from: endpoint(c.from), to: endpoint(c.to) }));
    merge(s, address('relations', a.id), { alternatives: choices, source_names: a.source_names ?? [] }, choices.flatMap(c => [c.from, c.to]));
  }
}
// Knowledge nodes and relation descriptors share transport, not graph identity.
// Member addresses are retrieval locations within their owner, not graph nodes.
function ownedGraph(s) {
  const owners = new Map(), folded = new Map(), roots = new Map();
  const isRoot = key => /^(entities|datasets|relations|types)\/[^#]+$/.test(key);
  const technical = key => /^(dimension_groups|measure_groups)\//.test(key) || key.includes('#bindings/');
  const relocate = value => typeof value === 'string' ? owners.get(value) || value
    : Array.isArray(value) ? value.map(relocate)
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k,relocate(v)])) : value;
  for (const [key, f] of s.facts) {
    if (technical(key)) continue;
    const target = owners.get(key) || key, value = { ...f.value }, refs = new Set(f.references);
    if (key.includes('#dimensions/') || key.includes('#measures/')) {
      const b = s.facts.get(value.binding), group = s.facts.get(value.group);
      const publish = decodeURIComponent(key.slice(key.lastIndexOf('/') + 1));
      const member = b?.value.members?.find(m => m.publish === publish);
      const {name, members, ...definition} = group?.value || {};
      Object.assign(value, definition, member ? Object.fromEntries(Object.entries(member).filter(([k]) => !['local','publish','kind'].includes(k))) : {}, f.value);
      if (b?.value.input) value.input = b.value.input;
      if (b?.value.field) value.field = b.value.field;
      if (typeof b?.value.nullable === 'boolean') value.nullable = b.value.nullable;
      for (const ref of [...(b?.references || []), ...(group?.references || [])]) refs.add(ref);
      delete value.binding; delete value.group; delete value.local;
    }
    if (key.startsWith('relations/')) value.relation = decodeURIComponent(key.slice('relations/'.length));
    folded.set(target, { key: target, value: relocate(value), references: [...refs].filter(ref => !technical(ref)).map(ref => owners.get(ref) || ref) });
  }
  for (const [key,f] of folded) if (isRoot(key)) roots.set(key, { key, value: { ...f.value }, references: new Set(), reference_sites: [] });
  for (const [key,f] of folded) {
    const [root,member] = key.split('#'), owner = roots.get(root);
    const path = member ? member.split('/').map(decodeURIComponent) : [];
    if (path.length) {
      const [category,name] = path;
      if (!Object.hasOwn(owner.value,category)) owner.value[category] = Object.create(null);
      Object.defineProperty(owner.value[category],name,{value:f.value,enumerable:true,writable:true,configurable:true});
    }
    for (const ref of f.references) {
      const [target,location] = ref.split('#');
      if (target !== root) owner.references.add(target);
      owner.reference_sites.push({path,target,...(location ? {target_path:location.split('/').map(decodeURIComponent)} : {})});
    }
  }
  const facts = [...roots.values()].map(f => ({...f,references:[...f.references],reference_sites:[...new Map(f.reference_sites.map(site => [json(site),site])).values()]}));
  return { facts: facts.filter(f => !f.key.startsWith('relations/')), relations: facts.filter(f => f.key.startsWith('relations/')), locations: [...folded.keys()] };
}
// 知识属性按实际可查询能力派生；归属来自显式 subject，不从任意外键猜测。
function conceptualProperties(s) {
  for (const [dataset, root] of s.facts) {
    if (!dataset.startsWith('datasets/') || dataset.includes('#') || !root.value.subjects?.length) continue;
    const props = new Map();
    for (const [key, fact] of s.facts) {
      if (!key.startsWith(dataset + '#dimensions/') && !key.startsWith(dataset + '#measures/')) continue;
      const dimension = key.startsWith(dataset + '#dimensions/');
      const field = fact.value.field ?? fact.value.anchor_field;
      if (!field) continue;
      const counter = !dimension && ['Count', 'CountDistinct'].includes(fact.value.aggregate);
      const name = decodeURIComponent((counter ? key : field).split('/').at(-1));
      const identity = counter ? key : field;
      let prop = props.get(identity);
      if (!prop) props.set(identity, prop = {name, field, dimensions: [], measures: [], counters: [], types: []});
      prop[counter ? 'counters' : dimension ? 'dimensions' : 'measures'].push(key);
      if (typeof fact.value.type === 'string' && !prop.types.includes(fact.value.type)) prop.types.push(fact.value.type);
    }
    root.value.props = [...props.values()];
  }
}
function memberOrigins(s) {
  const rawByField = new Map();
  for (const [key, {value}] of s.facts) {
    if (!key.includes('#dimensions/') || value.computed !== false || !value.projectable) continue;
    const candidates = rawByField.get(value.field) ?? [];
    candidates.push(key);
    rawByField.set(value.field, candidates);
  }
  function inputFields(dataset, expression) {
    if (expression.op === 'column') return [member(dataset, 'fields', expression.input.name)];
    if (expression.op === 'rate') return [...inputFields(dataset, expression.amount), ...inputFields(dataset, expression.duration)];
    return expression.input ? inputFields(dataset, expression.input) : [];
  }
  for (const [key, fact] of s.facts) {
    const [root, path] = key.split('#');
    if (!path?.match(/^(dimensions|measures)\//)) continue;
    const dataset = decodeURIComponent(root.split('/')[1]);
    const value = fact.value;
    const binding = s.facts.get(value.binding)?.value;
    const expression = binding?.input ?? binding?.members?.find(m => m.publish === decodeURIComponent(path.split('/')[1]))?.input;
    let origin;
    if (path.startsWith('measures/') && value.computed) {
      origin = [value.computed.left, value.computed.right].map(id => member(dataset, 'measures', id));
    } else if ((path.startsWith('dimensions/') && value.computed) || expression || value.sampling) {
      const fields = expression ? inputFields(dataset, expression) : [value.field ?? value.anchor_field];
      origin = fields.map(field => {
        const candidates = rawByField.get(field);
        return candidates?.length === 1 ? candidates[0] : undefined;
      });
    }
    if (origin?.length && origin.every(ref => ref !== key && s.facts.has(ref))) {
      value.origin = [...new Set(origin)];
      for (const ref of value.origin) fact.references.add(ref);
    }
  }
}
function finish(s) {
  applyMemberDescriptions(s);
  memberOrigins(s);
  conceptualProperties(s);
  const kinds = { entities: 'Entity', datasets: 'Dataset', dimension_groups: 'DimensionGroup', measure_groups: 'MeasureGroup', types: 'Ty', relations: 'Relation',
    bindings: 'Binding', roles: 'Role', fields: 'Field', dimensions: 'Dimension', measures: 'Measure', values: 'Value', time_roles: 'TimeRole', business_links: 'BusinessLink' };
  const {facts,relations: relationDescriptors,locations} = ownedGraph(s);
  const roots = new Map([...facts,...relationDescriptors].map(fact => [fact.key, fact.value]));
  const vocabulary = locations.map(key => {
    const [node, suffix] = key.split('#'), root = node.split('/'), part = suffix === undefined ? root : suffix.split('/');
    const name = decodeURIComponent(part[1]);
    const value = suffix === undefined ? roots.get(node) : part.reduce((value, key) => value?.[decodeURIComponent(key)], roots.get(node));
    const aliases = [...new Set([value?.label, ...(Array.isArray(value?.names) ? value.names : [])].filter(item => typeof item === 'string' && item && item !== name))];
    return { key, kind: kinds[part[0]], name, doc: value?.doc ?? '', aliases,
      owner: suffix === undefined ? null : root[0] === 'datasets' ? 'dataset' : 'ty', ownerValue: suffix === undefined ? null : decodeURIComponent(root[1]) };
  });
  return { graph: { knowledge_contract: 'ontology-knowledge-v5', intent_contract: 'ontology-intent-v1', addressing: 'node-member-uri-v1', discovery_roots: ['entities','datasets','relations'], revision: s.revision, facts, relations: relationDescriptors, items: [] }, vocabulary };
}
// Instructions and references come only from the private property publication path.
const operations = {types, field_types, entity, dataset, capabilities, relations};
const state = initialize(data.revision);
for (const [operation, argument] of data.instructions) operations[operation](state, argument);
return finish(state);
