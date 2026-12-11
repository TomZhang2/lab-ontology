import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {DAY_MS, normalizeUqlForSqlite, registerUqlShims, utcMonthStart} from '../evaluations/uql-capabilities/sqlite-uql-shim.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const telora = resolve(process.argv[2] ?? join(root, '../telora/target/release/telora'));
const directory = mkdtempSync(join(tmpdir(), 'uql-reference-'));
const db = new DatabaseSync(':memory:');

try {
    cpSync(join(root, 'ontology/src'), join(directory, 'ontology/src'), {recursive: true});
    cpSync(join(root, 'ontology/telora-crate.json'), join(directory, 'ontology/telora-crate.json'));
    writeFileSync(join(directory, "telora-config.json"), JSON.stringify({version: 1, members: ["ontology"]}));
    writeFileSync(join(directory, "telora-lock.json"), JSON.stringify({version: 1, packages: {ontology: {source: {workspace: "ontology"}, dependencies: []}}}));
    cpSync(join(root, 'ontology/tests/uql.telora'), join(directory, 'ontology/src/uql_cases.telora'));
    const cases = JSON.parse(execFileSync(telora, [
        '-C', join(directory, 'ontology'), 'eval', '@src/uql_cases:execution_queries', '--request-fuel', '100000'
    ], {encoding: 'utf8'}));
    registerUqlShims(db);
    db.exec(`CREATE TABLE events(id INTEGER, category TEXT, kind TEXT, amount INTEGER, ts INTEGER, ip TEXT);
    INSERT INTO events VALUES (1,'A','active',10,100,'10.4.0.1'), (2,'A','active',NULL,200,'10.40.0.1'),
        (3,'A','idle',30,200,'192.0.2.5'), (4,'B','active',20,100,'10.4.1.7'),
        (5,'B','active',50,200,NULL), (6,'C','ÉACTIVE',0,NULL,'10.4.0.9'), (7,NULL,'active',0,300,'9.1.1.1')`);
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
        // 10.4.0.0/16: binary prefix range ["10.4.", "10.4/") keeps 10.40.x.x out.
        'subnet': [[1], [4], [6]],
    };
    expected.joined_ratio_count = [[3]];
    // The zone stays a host-bound symbolic parameter in UQL; the reference
    // execution substitutes a literal zone before preparing the statement.
    const zones = {
        'zoned_day': 'America/New_York', 'zoned_day_dst': 'America/New_York',
        'zoned_day_half': 'Asia/Kolkata', 'zoned_day_fixed': '+05:30',
        'zoned_month': 'America/New_York', 'zoned_day_null': 'America/New_York',
        'zoned_epoch_day': 'America/New_York',
        'zoned_day_midnight_repeat': 'America/Havana',
        'zoned_day_midnight_repeat_late': 'America/Havana',
        'zoned_day_midnight_skipped': 'America/Havana',
    };
    const zonedExpected = {
        'zoned_day': [['2026-03-05 05:00:00']],
        'zoned_day_dst': [['2026-03-07 05:00:00']],
        'zoned_day_half': [['2026-03-04 18:30:00']],
        'zoned_day_fixed': [['2026-03-04 18:30:00']],
        'zoned_month': [['2026-03-01 05:00:00']],
        'zoned_day_null': [[null]],
        'zoned_epoch_day': [['2009-02-13 05:00:00']],
        // America/Havana 2026-11-01: repeated local midnight, bucket start is
        // the later instant (05:00Z) for both members of the pair.
        'zoned_day_midnight_repeat': [['2026-11-01 05:00:00']],
        'zoned_day_midnight_repeat_late': [['2026-11-01 05:00:00']],
        // America/Havana 2026-03-08: skipped local midnight, bucket start uses
        // the pre-transition offset (the 05:00Z transition instant).
        'zoned_day_midnight_skipped': [['2026-03-08 05:00:00']],
    };
    const unordered = new Set(['grouped', 'distinct', 'union', 'latest', 'joined']);
    const seen = new Set();
    for (const {name, query} of cases) {
        assert.equal(query.sql.match(/\?/g)?.length ?? 0, query.bindings.length, name);
        const zoned = Object.hasOwn(zones, name);
        const sql = normalizeUqlForSqlite(query.sql)
            .replace(/:__dari_\d+/, zoned ? `'${zones[name]}'` : match => match);
        const statement = db.prepare(sql);
        statement.setReturnArrays(true);
        const actual = statement.all(...query.bindings);
        let wanted;
        if (name === 'epoch_utc') {
            const value = query.bindings[0];
            let text = null;
            if (value !== null) {
                const rem = ((value % 1000) + 1000) % 1000;
                text = new Date(value - rem).toISOString().slice(0, 19) + '.' + String(rem).padStart(3, '0') + 'Z';
            }
            wanted = [[text]];
        } else if (name.startsWith('epoch_')) {
            const value = query.bindings[0];
            let bucket = null;
            if (value !== null && value >= -62135596800000 && value < 253402300800000) {
                const width = name === 'epoch_hour' ? 3600000 : DAY_MS;
                bucket = name === 'epoch_month' ? utcMonthStart(value).getTime() : Math.floor(value / width) * width;
            }
            wanted = [[bucket]];
        } else if (zoned) {
            wanted = zonedExpected[name];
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
