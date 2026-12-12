import { test } from 'node:test';

import { Database } from '@deepkit/orm';
import { expect } from '@deepkit/run/expect';
import { sql } from '@deepkit/sql';
import { DatabaseField, PrimaryKey, UUID, entity, integer, uuid } from '@deepkit/type';

import { PostgresDatabaseAdapter } from '../src/postgres-adapter.js';
import { databaseFactory } from './factory.js';

/**
 * A multi-row upsert binds one ARRAY per column on Postgres (`INSERT … SELECT * FROM unnest($1::text[],
 * $2::integer[]) ON CONFLICT …`) instead of a parameter per value. The claim these tests hold: the rows
 * that reach the table are the same either way, for every type the array form takes, and a column of any
 * other type keeps the whole set on a parameter per value.
 */

/** Every upsert statement the platform builds while `run` runs. */
async function statementsOf(database: Database<PostgresDatabaseAdapter>, run: () => Promise<unknown>): Promise<string[]> {
    const platform = database.adapter.platform;
    const original = platform.getUpsertSQL.bind(platform);
    const statements: string[] = [];
    platform.getUpsertSQL = spec => {
        const sql = original(spec);
        statements.push(sql);
        return sql;
    };
    try {
        await run();
    } finally {
        platform.getUpsertSQL = original;
    }
    return statements;
}

test('a multi-row upsert binds one array per column; one row keeps a parameter per value', async () => {
    @entity.name('upsert_arrays_shape')
    class KV {
        key: string & PrimaryKey = '';
        value: integer = 0;
    }

    const database = await databaseFactory([KV]);
    try {
        const many = await statementsOf(database, () =>
            database.query(KV).insertOrUpdate([
                { key: 'a', value: 1 },
                { key: 'b', value: 2 },
                { key: 'c', value: 3 },
            ]),
        );
        expect(many).toEqual(['INSERT INTO "upsert_arrays_shape" ("key", "value") SELECT * FROM unnest($1::text[], $2::integer[]) ' + 'ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"']);

        const one = await statementsOf(database, () => database.query(KV).insertOrUpdate({ key: 'd', value: 4 }));
        expect(one).toEqual(['INSERT INTO "upsert_arrays_shape" ("key", "value") VALUES ($1::text, $2::integer) ' + 'ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"']);

        const rows = await database.query(KV).orderBy('key', 'asc').find();
        expect(rows.map(r => [r.key, r.value])).toEqual([
            ['a', 1],
            ['b', 2],
            ['c', 3],
            ['d', 4],
        ]);
    } finally {
        database.disconnect();
    }
});

test('the array form writes the rows a parameter per value writes, type by type', async () => {
    interface Doc {
        title: string;
        tags: string[];
        nested: { n: number | null };
    }

    @entity.name('upsert_arrays_types')
    class Row {
        id: string & PrimaryKey & DatabaseField<{ type: 'bigint' }> = '0';
        text: string = '';
        short: string & DatabaseField<{ type: 'varchar(40)' }> = '';
        maybeText: (string | null) & DatabaseField<{ type: 'text' }> = null;
        float: number = 0;
        maybeFloat: (number | null) & DatabaseField<{ type: 'double precision' }> = null;
        int: integer = 0;
        big: string & DatabaseField<{ type: 'bigint' }> = '0';
        exact: string & DatabaseField<{ type: 'numeric(20,6)' }> = '0';
        flag: boolean = false;
        maybeFlag: (boolean | null) & DatabaseField<{ type: 'boolean' }> = null;
        at: Date = new Date(0);
        atZoned: (Date | null) & DatabaseField<{ type: 'timestamptz' }> = null;
        doc: Doc & DatabaseField<{ type: 'jsonb' }> = { title: '', tags: [], nested: { n: null } };
        list: string[] & DatabaseField<{ type: 'jsonb' }> = [];
        anything: unknown & DatabaseField<{ type: 'jsonb' }> = null;
        scalarUnion: string | number | null = null;
        bytes: Uint8Array = new Uint8Array(0);
    }

    // The strings an array literal has to quote or escape, and the ones it must not mistake for a NULL.
    const awkward = ['', 'NULL', 'null', '{}', '{a,b}', 'a,b', 'say "hi"', 'back\\slash', "it's", ' padded ', 'line\nbreak', 'tab\there', 'ünï©ødé 🧪'];
    const rows: Row[] = awkward.map((text, i) => ({
        id: String(9_000_000_000_000 + i),
        text,
        short: text.slice(0, 40),
        maybeText: i % 3 === 0 ? null : text,
        float: [0, -0.5, 1e-7, 1.7976931348623157e308, 123456.789][i % 5],
        maybeFloat: i % 2 === 0 ? null : i / 7,
        int: i - 5,
        big: i % 2 === 0 ? '9223372036854775807' : '-9223372036854775808',
        exact: i % 2 === 0 ? '12345678901234.123456' : '-0.000001',
        flag: i % 2 === 0,
        maybeFlag: [true, false, null][i % 3],
        at: new Date(Date.UTC(2026, 11, 11, 10, 20, 30, i)),
        atZoned: i % 4 === 0 ? null : new Date(Date.UTC(1999, 0, 1 + i, 23, 59, 59, 999)),
        doc: { title: text, tags: [text, 'x'], nested: { n: i % 2 === 0 ? null : i } },
        list: i % 2 === 0 ? [] : [text, '"', ','],
        anything: [null, 'null', 7, true, [1, [2]], { a: text }][i % 6],
        scalarUnion: [null, text, i][i % 3],
        bytes: new Uint8Array([0, i, 255, 92, 34]),
    }));

    const database = await databaseFactory([Row]);
    try {
        // What the table holds, as the server prints it: a comparison no deserializer sits between.
        const stored = async () => {
            const result = await database.raw<{ line: string }>(sql`SELECT r::text AS line FROM "upsert_arrays_types" r ORDER BY id`).find();
            return result.map(r => r.line);
        };

        const arrays = await statementsOf(database, () => database.query(Row).insertOrUpdate(rows));
        expect(arrays.length).toBe(1);
        expect(arrays[0]).toContain('SELECT * FROM unnest($1::bigint[], $2::text[], $3::varchar(40)[]');
        const fromArrays = await stored();
        const readFromArrays = await database.query(Row).orderBy('id', 'asc').find();

        await database.query(Row).deleteMany();
        database.adapter.platform.upsertFromArrays = false;
        const values = await statementsOf(database, () => database.query(Row).insertOrUpdate(rows));
        expect(values.length).toBe(1);
        expect(values[0]).toContain(' VALUES ($1::bigint, $2::text, $3::varchar(40)');
        const fromValues = await stored();

        expect(fromArrays.length).toBe(rows.length);
        expect(fromArrays).toEqual(fromValues);

        // And they are the rows that were handed in: the strings an array literal must quote come back whole.
        expect(readFromArrays.map(r => r.text)).toEqual(awkward);
        expect(readFromArrays.map(r => r.maybeText)).toEqual(rows.map(r => r.maybeText));
        expect(readFromArrays.map(r => r.doc)).toEqual(rows.map(r => r.doc));
        expect(readFromArrays.map(r => r.list)).toEqual(rows.map(r => r.list));
        expect(readFromArrays.map(r => r.anything)).toEqual(rows.map(r => r.anything));
        expect(readFromArrays.map(r => r.scalarUnion)).toEqual(rows.map(r => r.scalarUnion));
        expect(readFromArrays.map(r => r.big)).toEqual(rows.map(r => r.big));
        expect(readFromArrays.map(r => r.float)).toEqual(rows.map(r => r.float));
        expect(readFromArrays.map(r => r.at.getTime())).toEqual(rows.map(r => r.at.getTime()));
        expect(readFromArrays.map(r => r.atZoned?.getTime() ?? null)).toEqual(rows.map(r => r.atZoned?.getTime() ?? null));
        expect(readFromArrays.map(r => [...r.bytes])).toEqual(rows.map(r => [...r.bytes]));
    } finally {
        database.disconnect();
    }
});

test('a column the array form does not take keeps the whole set on a parameter per value', async () => {
    @entity.name('upsert_arrays_uuid')
    class Row {
        // A uuid is bound alone as 16 raw bytes; the text of an array element cannot carry those.
        id: UUID & PrimaryKey = uuid();
        name: string = '';
    }

    @entity.name('upsert_arrays_custom')
    class Custom {
        id: string & PrimaryKey = '';
        // A type the list of array-bound types does not know.
        span: string & DatabaseField<{ type: 'interval' }> = '1 hour';
    }

    const database = await databaseFactory([Row, Custom]);
    try {
        const rows = [new Row(), new Row(), new Row()];
        rows.forEach((row, i) => (row.name = `n${i}`));
        const statements = await statementsOf(database, () => database.query(Row).insertOrUpdate(rows));
        expect(statements.length).toBe(1);
        expect(statements[0]).toContain(' VALUES ($1::uuid, $2::text), ($3::uuid, $4::text), ($5::uuid, $6::text) ');
        const read = await database.query(Row).orderBy('name', 'asc').find();
        expect(read.map(r => r.id)).toEqual(rows.map(r => r.id));

        const custom = await statementsOf(database, () =>
            database.query(Custom).insertOrUpdate([
                { id: 'a', span: '1 day' },
                { id: 'b', span: '02:00:00' },
            ]),
        );
        expect(custom[0]).toContain(' VALUES ($1::text, $2::interval), ($3::text, $4::interval) ');
        expect(await database.query(Custom).count()).toBe(2);
    } finally {
        database.disconnect();
    }
});

test('the array form keeps the guard, DO NOTHING, and the session transaction', async () => {
    @(entity.name('upsert_arrays_rules').index(['teamId', 'userId'], { unique: true }))
    class Member {
        id: string & PrimaryKey = '';
        teamId: string & DatabaseField<{ name: 'team_id' }> = '';
        userId: string & DatabaseField<{ name: 'user_id' }> = '';
        role: string = '';
        version: integer = 0;
    }

    const database = await databaseFactory([Member]);
    try {
        const first = await database.query(Member).insertOrUpdate(
            [
                { id: '1', teamId: 't', userId: 'a', role: 'viewer', version: 2 },
                { id: '2', teamId: 't', userId: 'b', role: 'viewer', version: 2 },
            ],
            { on: ['teamId', 'userId'], update: ['role', 'version'], guard: { version: '>' } },
        );
        expect(first.modified).toBe(2);

        // One row is stale (version 1 <= 2), one moves forward, one is new.
        const statements = await statementsOf(database, async () => {
            const second = await database.query(Member).insertOrUpdate(
                [
                    { id: '3', teamId: 't', userId: 'a', role: 'stale', version: 1 },
                    { id: '4', teamId: 't', userId: 'b', role: 'editor', version: 3 },
                    { id: '5', teamId: 't', userId: 'c', role: 'owner', version: 1 },
                ],
                { on: ['teamId', 'userId'], update: ['role', 'version'], guard: { version: '>' } },
            );
            expect(second.modified).toBe(2);
        });
        expect(statements[0]).toContain('FROM unnest(');
        expect(statements[0]).toContain('ON CONFLICT ("team_id", "user_id") DO UPDATE SET "role" = EXCLUDED."role", "version" = EXCLUDED."version" ' + 'WHERE EXCLUDED."version" > "upsert_arrays_rules"."version"');
        const rows = await database.query(Member).orderBy('userId', 'asc').find();
        expect(rows.map(r => [r.id, r.userId, r.role, r.version])).toEqual([
            ['1', 'a', 'viewer', 2],
            ['2', 'b', 'editor', 3],
            ['5', 'c', 'owner', 1],
        ]);

        // DO NOTHING: the rows that exist are skipped, and of two rows for one new key the first wins.
        const ignored = await database.query(Member).insertOrIgnore(
            [
                { id: '6', teamId: 't', userId: 'a', role: 'x', version: 9 },
                { id: '7', teamId: 't', userId: 'd', role: 'first', version: 1 },
                { id: '8', teamId: 't', userId: 'd', role: 'second', version: 1 },
            ],
            ['teamId', 'userId'],
        );
        expect(ignored.modified).toBe(1);
        expect((await database.query(Member).filter({ userId: 'd' }).findOne()).role).toBe('first');

        // The statement runs on the session's transaction: a rollback takes its rows back.
        const session = database.createSession();
        session.useTransaction();
        await session.query(Member).insertOrUpdate(
            [
                { id: '9', teamId: 'u', userId: 'a', role: 'viewer', version: 1 },
                { id: '10', teamId: 'u', userId: 'b', role: 'viewer', version: 1 },
            ],
            { on: ['teamId', 'userId'] },
        );
        await session.rollback();
        expect(await database.query(Member).filter({ teamId: 'u' }).count()).toBe(0);
    } finally {
        database.disconnect();
    }
});

test('a set past the row ceiling of the array form is several statements of one text', async () => {
    @entity.name('upsert_arrays_split')
    class KV {
        key: string & PrimaryKey = '';
        value: integer = 0;
    }

    const database = await databaseFactory([KV]);
    try {
        database.adapter.platform.maxArrayUpsertRows = 2;
        const rows = Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, value: i }));

        // The rows each array-bound statement carried, read off the connection it ran on.
        const carried: number[] = [];
        const pool = database.adapter.connectionPool;
        const getConnection = pool.getConnection.bind(pool);
        pool.getConnection = async (...args) => {
            const connection = await getConnection(...args);
            const run = connection.run.bind(connection);
            connection.run = async (sql: string, params: any[] = []) => {
                if (sql.includes('FROM unnest(')) carried.push(params[0].length);
                return run(sql, params);
            };
            return connection;
        };

        const statements = await statementsOf(database, async () => {
            const result = await database.query(KV).insertOrUpdate(rows);
            expect(result.modified).toBe(5);
        });
        pool.getConnection = getConnection;
        // The text is built once and serves every chunk; the last chunk is an array of one row.
        expect(statements.length).toBe(1);
        expect(carried).toEqual([2, 2, 1]);

        const updated = await database.query(KV).insertOrUpdate(rows.map(r => ({ ...r, value: r.value + 10 })));
        expect(updated.modified).toBe(5);
        const read = await database.query(KV).orderBy('key', 'asc').find();
        expect(read.map(r => r.value)).toEqual([10, 11, 12, 13, 14]);

        // The duplicate-key rule is stated before the first statement, whatever the form.
        await expect(
            database.query(KV).insertOrUpdate([
                { key: 'z', value: 1 },
                { key: 'z', value: 2 },
            ]),
        ).rejects.toThrowError('two rows carry the same conflict key (key=z)');
        expect(await database.query(KV).filter({ key: 'z' }).has()).toBe(false);
    } finally {
        database.disconnect();
    }
});

test('a statement is cut where its bound values would pass the byte budget, in either form', async () => {
    @entity.name('upsert_arrays_bytes')
    class Doc {
        key: string & PrimaryKey = '';
        body: string = '';
    }

    const database = await databaseFactory([Doc]);
    try {
        const platform = database.adapter.platform;
        // A row here weighs its key (2) and its body: 40 for most, 500 for the fourth.
        platform.maxUpsertStatementBytes = 100;
        const rows = Array.from({ length: 7 }, (_, i) => ({ key: `k${i}`, body: (i === 3 ? 'W' : 'x').repeat(i === 3 ? 500 : 40) }));

        // The rows each statement carried, read off the connection it ran on.
        const carried: number[] = [];
        const pool = database.adapter.connectionPool;
        const getConnection = pool.getConnection.bind(pool);
        pool.getConnection = async (...args) => {
            const connection = await getConnection(...args);
            const run = connection.run.bind(connection);
            connection.run = async (sql: string, params: any[] = []) => {
                if (sql.includes('FROM unnest(')) carried.push(params[0].length);
                else if (sql.includes('ON CONFLICT')) carried.push(params.length / 2);
                return run(sql, params);
            };
            return connection;
        };

        try {
            // Two rows fit the budget, a third would pass it; the row heavier than the whole
            // budget is sent alone, and the rows after it fill statements again.
            for (const fromArrays of [true, false]) {
                platform.upsertFromArrays = fromArrays;
                carried.length = 0;
                const result = await database.query(Doc).insertOrUpdate(rows);
                expect(result.modified).toBe(7);
                expect(carried).toEqual([2, 1, 1, 2, 1]);
                const read = await database.query(Doc).orderBy('key', 'asc').find();
                expect(read.map(r => r.body.length)).toEqual([40, 40, 40, 500, 40, 40, 40]);
            }

            // The row ceiling still cuts a statement the budget would let grow.
            platform.upsertFromArrays = true;
            platform.maxUpsertStatementBytes = 1_000_000;
            platform.maxArrayUpsertRows = 3;
            carried.length = 0;
            await database.query(Doc).insertOrUpdate(rows);
            expect(carried).toEqual([3, 3, 1]);
        } finally {
            pool.getConnection = getConnection;
        }
    } finally {
        database.disconnect();
    }
});

test('a failed multi-row upsert names how many rows and about how many bytes its statement carried', async () => {
    @entity.name('upsert_arrays_error')
    class Doc {
        key: string & PrimaryKey = '';
        body: string = '';
    }

    const database = await databaseFactory([Doc]);
    try {
        // No unique index on `body`, so Postgres refuses the ON CONFLICT target.
        const failing = database.query(Doc).insertOrUpdate(
            [
                { key: 'a', body: 'x'.repeat(10) },
                { key: 'b', body: 'y'.repeat(10) },
            ],
            { on: ['body'] },
        );
        await expect(failing).rejects.toThrowError('Could not upsert Doc into database (2 rows, about 22 bytes bound in one statement)');
        await expect(failing).rejects.toThrowError('no unique or exclusion constraint matching the ON CONFLICT specification');

        // One row within the budget says nothing about size: it is not the reason.
        const single = database.query(Doc).insertOrUpdate({ key: 'a', body: 'x' }, { on: ['body'] });
        await expect(single).rejects.toThrowError('Could not upsert Doc into database: ');
    } finally {
        database.disconnect();
    }
});
