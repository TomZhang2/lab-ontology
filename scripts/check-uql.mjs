import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const telora = resolve(process.argv[2] ?? join(root, '../telora/target/release/telora'));
const directory = mkdtempSync(join(tmpdir(), 'uql-reference-'));
const db = new DatabaseSync(':memory:');
const day = 86400000;
const date = value => typeof value === 'number' ? new Date(value * 1000) :
    new Date(value.length === 10 ? value + 'T00:00:00Z' : value.replace(' ', 'T') + 'Z');
const timestamp = value => value.toISOString().slice(0, 19).replace('T', ' ');
const month = value => {
    const start = new Date(value);
    start.setUTCDate(1);
    start.setUTCHours(0, 0, 0, 0);
    return start;
};
function register(name, implementation) {
    db.function(name, {varargs: true}, (...args) => args.includes(null) ? null : implementation(...args));
}
function normalize(sql) {
    // SQLite TIMESTAMP affinity coerces text to a number. The shims consume UTC text.
    const tokens = sql.match(/'(?:''|[^'])*'|`[^`]*`|[A-Za-z_]+|\s+|<=>|./gs);
    const stack = [];
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === '<=>') tokens[i] = ' IS ';
        if (tokens[i] === 'TIMESTAMP' && tokens[i + 2]?.startsWith("'")) {
            tokens[i] = tokens[i + 1] = '';
        }
        if (tokens[i] === '(') stack.push(i);
        if (tokens[i] !== ')') continue;
        const open = stack.pop();
        if (tokens[open - 1] === 'CAST' && tokens.slice(i - 4, i).join('') === ' AS TIMESTAMP') {
            tokens[open - 1] = '';
            tokens.splice(i - 4, 4, '', '', '', '');
        }
    }
    return tokens.join('');
}

try {
    cpSync(join(root, 'ontology/src'), join(directory, 'ontology/src'), {recursive: true});
    cpSync(join(root, 'ontology/telora-crate.json'), join(directory, 'ontology/telora-crate.json'));
    writeFileSync(join(directory, "telora-config.json"), JSON.stringify({version: 1, members: ["ontology"]}));
    writeFileSync(join(directory, "telora-lock.json"), JSON.stringify({version: 1, packages: {ontology: {source: {workspace: "ontology"}, dependencies: []}}}));
    cpSync(join(root, 'ontology/tests/uql.telora'), join(directory, 'ontology/src/uql_cases.telora'));
    const cases = JSON.parse(execFileSync(telora, [
        '-C', join(directory, 'ontology'), 'eval', '@src/uql_cases:execution_queries', '--request-fuel', '100000'
    ], {encoding: 'utf8'}));
    register('mod', (a, b) => a % b);
    register('concat', (...values) => values.join(''));
    register('char_length', value => Array.from(value).length);
    register('regexp_count', (value, pattern) => [...value.matchAll(new RegExp(pattern, 'g'))].length);
    register('date_trunc', (unit, value) => {
        assert.ok(unit === 'day' || unit === 'month');
        const start = unit === 'month' ? month(date(value)) : date(value);
        start.setUTCHours(0, 0, 0, 0);
        return timestamp(start).slice(0, value.length === 10 ? 10 : 19);
    });
    register('timestampadd', (unit, count, value) => {
        assert.equal(unit, 'DAY');
        return timestamp(new Date(date(value).getTime() + count * day));
    });
    register('timestampdiff', (unit, start, end) => {
        assert.equal(unit, 'SECOND');
        return Math.trunc((date(end) - date(start)) / 1000);
    });
    register('timestamp_format', (value, format) => {
        const [ymd, hms] = timestamp(date(value)).split(' ');
        assert.ok(format === '%Y-%m-%d' || format === '%H:%i:%s');
        return format === '%Y-%m-%d' ? ymd : hms;
    });
    register('time_floor', (value, unit) => {
        assert.equal(unit, 'PT1H');
        return timestamp(new Date(Math.floor(date(value) / 3600000) * 3600000));
    });
    db.exec(`CREATE TABLE events(id INTEGER, category TEXT, kind TEXT, amount INTEGER, ts INTEGER);
    INSERT INTO events VALUES (1,'A','active',10,100), (2,'A','active',NULL,200),
        (3,'A','idle',30,200), (4,'B','active',20,100), (5,'B','active',50,200),
        (6,'C','ÉACTIVE',0,NULL), (7,NULL,'active',0,300)`);
    const ids = Array.from({length: 7}, (_, index) => [index + 1]);
    const expected = {
        'rows': ids, 'desc': [[5], [3], [4], [1], [6], [7], [2]],
        'scoped': [[1], [2], [4], [5], [7]],
        'grouped': [['B', 2, 4], [null, 1, 2], ['A', 1, 2], ['C', 0, 0]],
        'distinct': [[null], ['A'], ['B'], ['C']],
        'group_count': [[4]], 'union': ids, 'set_count': [[7]],
        'exists': [[1], [2], [3], [4], [5]], 'not_exists': [[6], [7]],
        'scalar': [[3], [4], [5]], 'ranked': [[4], [5]],
        'latest': [[null, 0], ['A', null], ['B', 50], ['C', null]],
        'partitioned': [[null, 7], ['A', 3], ['A', 1], ['B', 5], ['B', 4], ['C', 6]],
        'partitioned_hidden_key': [[7], [3], [1], [5], [4], [6]],
        'joined': [[1, 1], [1, 1], [2, 2], [0, 0]], 'joined_count': [[4]],
        'joined_ratio': [[1, 1, 1.0], [1, 1, 1.0]],
        'capped': [[1]],
        'lower': [['active'], ['active'], ['idle'], ['active'], ['active'], ['Éactive'], ['active']],
        'days_ago': Array(7).fill(['2026-03-03T07:25:00Z']), 'days_ago_null': Array(7).fill([null]),
        'bucket_hour': Array(7).fill(['2026-03-05 07:00:00']),
    };
    expected.joined_ratio_count = [[3]];
    const unordered = new Set(['grouped', 'distinct', 'union', 'latest', 'joined']);
    const seen = new Set();
    for (const {name, query} of cases) {
        assert.equal(query.sql.match(/\?/g)?.length ?? 0, query.bindings.length, name);
        const statement = db.prepare(normalize(query.sql));
        statement.setReturnArrays(true);
        const actual = statement.all(...query.bindings);
        let wanted;
        if (name.startsWith('epoch_')) {
            const value = query.bindings[0];
            let bucket = null;
            if (value !== null && value >= -62135596800000 && value < 253402300800000) {
                const width = name === 'epoch_hour' ? 3600000 : day;
                bucket = name === 'epoch_month' ? month(value).getTime() : Math.floor(value / width) * width;
            }
            wanted = [[bucket]];
        } else {
            seen.add(name);
            wanted = expected[name];
        }
        const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
        assert.deepEqual(unordered.has(name) ? sorted(actual) : actual,
            unordered.has(name) ? sorted(wanted) : wanted, name);
    }
    assert.deepEqual(seen, new Set(Object.keys(expected)));
    console.log(`SQLite reference execution passed for ${cases.length} generated UQL queries`);
} finally {
    db.close();
    rmSync(directory, {recursive: true, force: true});
}
