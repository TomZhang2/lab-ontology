import { DatabaseSync } from 'node:sqlite';

export function open(fixture, { configure, normalize } = {}) {
    const db = new DatabaseSync(':memory:');
    try {
        configure?.(db);
        db.exec(fixture.create);
        const insert = db.prepare(fixture.insert);
        for (const row of fixture.rows) insert.run(...row);
    } catch (error) {
        db.close();
        throw error;
    }
    return {
        query(sql, bindings, numbered = false) {
            const stmt = db.prepare(!numbered && normalize ? normalize(sql) : sql);
            stmt.setReturnArrays(true);
            const rows = numbered
                ? stmt.all(Object.fromEntries(bindings.map((v, i) => [String(i + 1), v])))
                : stmt.all(...bindings);
            return { columns: stmt.columns().map(c => c.name), rows };
        },
        close() { db.close(); }
    };
}

export const engine = 'sqlite';
