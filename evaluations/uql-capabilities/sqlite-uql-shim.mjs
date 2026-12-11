import assert from 'node:assert/strict';
import { open as openSqlite } from './sqlite.mjs';

export const DAY_MS = 86400000;

const parseUtcDate = value => typeof value === 'number'
    ? new Date(value * 1000)
    : new Date(value.length === 10 ? value + 'T00:00:00Z' : value.replace(' ', 'T') + 'Z');

const formatUtcTimestamp = value => value.toISOString().slice(0, 19).replace('T', ' ');

export const utcMonthStart = value => {
    const start = new Date(value);
    start.setUTCDate(1);
    start.setUTCHours(0, 0, 0, 0);
    return start;
};

const zoneOffsetMs = (zone, instant) => {
    if (/^[+-]\d{2}:\d{2}$/.test(zone)) {
        const sign = zone[0] === '-' ? -1 : 1;
        return sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4))) * 60000;
    }
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: zone, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(instant).map(part => [part.type, part.value]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - instant.getTime();
};

// The zoned bucket start is the absolute instant of the truncated zone wall
// clock. Resolving the wall clock back to an instant follows the shared
// calendar bucket convention (dari-core calendar.ts, matching PostgreSQL):
// when local midnight repeats, pick the later instant; when it is skipped,
// use the pre-transition offset. Candidate offsets are sampled around the
// wall clock and each candidate is validated against the exact wall clock.
const resolveWallClock = (wallMs, zone) => {
    const offsets = new Set();
    for (let delta = -48; delta <= 48; delta += 12) {
        offsets.add(zoneOffsetMs(zone, new Date(wallMs + delta * 3600000)));
    }
    const candidates = [...offsets].map(offset => wallMs - offset);
    const exact = candidates.filter(ms => ms + zoneOffsetMs(zone, new Date(ms)) === wallMs);
    return Math.max(...(exact.length ? exact : candidates));
};

const zonedBucketStart = (instant, unit, zone) => {
    const wall = instant.getTime() + zoneOffsetMs(zone, instant);
    const truncated = unit === 'month' ? utcMonthStart(wall).getTime() : Math.floor(wall / DAY_MS) * DAY_MS;
    return new Date(resolveWallClock(truncated, zone));
};

export function registerUqlShims(db) {
    const register = (name, implementation) => {
        db.function(name, { varargs: true }, (...args) => args.includes(null) ? null : implementation(...args));
    };
    register('mod', (a, b) => a % b);
    register('concat', (...values) => values.join(''));
    register('char_length', value => Array.from(value).length);
    register('regexp', (pattern, value) => Number(new RegExp(pattern).test(value)));
    register('date_trunc', (unit, value, zone) => {
        assert.ok(unit === 'day' || unit === 'month');
        if (zone !== undefined) {
            const instant = typeof value === 'number' ? new Date(value) : parseUtcDate(value);
            return formatUtcTimestamp(zonedBucketStart(instant, unit, zone));
        }
        const start = unit === 'month' ? utcMonthStart(parseUtcDate(value)) : parseUtcDate(value);
        start.setUTCHours(0, 0, 0, 0);
        return formatUtcTimestamp(start).slice(0, value.length === 10 ? 10 : 19);
    });
    register('timestampadd', (unit, count, value) => {
        assert.ok(unit === 'DAY' || unit === 'SECOND');
        const step = unit === 'DAY' ? count * DAY_MS : count * 1000;
        return formatUtcTimestamp(new Date(parseUtcDate(value).getTime() + step));
    });
    register('timestampdiff', (unit, start, end) => {
        assert.equal(unit, 'SECOND');
        return Math.trunc((parseUtcDate(end) - parseUtcDate(start)) / 1000);
    });
    register('timestamp_format', (value, format) => {
        const [ymd, hms] = formatUtcTimestamp(parseUtcDate(value)).split(' ');
        assert.ok(format === '%Y-%m-%d' || format === '%H:%i:%s');
        return format === '%Y-%m-%d' ? ymd : hms;
    });
    register('time_floor', (value, unit) => {
        assert.equal(unit, 'PT1H');
        return formatUtcTimestamp(new Date(Math.floor(parseUtcDate(value) / 3600000) * 3600000));
    });
    register('utc_timestamp', () => formatUtcTimestamp(new Date()));
    register('unix_timestamp', (...args) => args.length === 0
        ? Math.floor(Date.now() / 1000)
        : Math.floor(parseUtcDate(args[0]).getTime() / 1000));
    register('date_format', (value, format) => {
        assert.equal(format, '%Y-%m-%d %H:%M:%S');
        return formatUtcTimestamp(parseUtcDate(value));
    });
    register('from_unixtime', (seconds, format) => {
        assert.equal(format, 'YYYY-MM-DD"T"HH24:MI:SS');
        return new Date(seconds * 1000).toISOString().slice(0, 19);
    });
    register('right', (value, count) => value.slice(-count));
}

export function normalizeUqlForSqlite(sql) {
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
        const castType = tokens.slice(i - 4, i).join('');
        if (tokens[open - 1] === 'CAST' && [' AS TIMESTAMP', ' AS DATETIME', ' AS varchar'].includes(castType)) {
            tokens[open - 1] = '';
            tokens.splice(i - 4, 4, '', '', '', '');
        }
    }
    return tokens.join('');
}

export function open(fixture) {
    return openSqlite(fixture, { configure: registerUqlShims, normalize: normalizeUqlForSqlite });
}

export const engine = 'sqlite-uql-shim';
