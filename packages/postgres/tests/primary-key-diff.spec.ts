import { test } from 'node:test';

import { DatabaseEntityRegistry, MigrateOptions } from '@deepkit/orm';
import { expect } from '@deepkit/run/expect';
import { DatabaseComparator, DatabaseModel } from '@deepkit/sql';
import { PrimaryKey, entity } from '@deepkit/type';

import { PostgresDatabaseAdapter } from '../src/postgres-adapter.js';

function adapterFromEnv(): PostgresDatabaseAdapter {
    return new PostgresDatabaseAdapter({
        host: process.env.POSTGRES_HOST || 'localhost',
        port: parseInt(process.env.POSTGRES_PORT || '15432', 10),
        database: process.env.POSTGRES_DB || 'postgres',
        user: process.env.POSTGRES_USER || 'postgres',
        password: process.env.POSTGRES_PASSWORD || undefined,
    });
}

@(entity.name('pkDiffProbe').collection('pk_diff_probe').index(['kind'], { where: '"kind" IS NOT NULL' }))
class Probe {
    code: string & PrimaryKey = '';
    serial: number = 0;
    kind: string | null = null;
}

const declaredModel = (adapter: PostgresDatabaseAdapter) => {
    const declared = new DatabaseModel([], adapter.getName());
    adapter.platform.createTables(DatabaseEntityRegistry.from([Probe]), declared);
    return declared;
};

/**
 * The schema diff SEES the primary key. A table whose key sits on another column
 * than the entity declares is a difference, its DDL drops the constraint by the
 * name the database gave it, and applying that DDL leaves nothing to diff.
 */
test('a primary key on another column is a difference, and its DDL closes it', async () => {
    const adapter = adapterFromEnv();
    const connection = await adapter.connectionPool.getConnection();
    const live = async () => {
        const model = new DatabaseModel([], adapter.getName());
        await new adapter.platform.schemaParserType(connection, adapter.platform).parse(model, ['pk_diff_probe']);
        return model;
    };
    try {
        await connection.run(`DROP TABLE IF EXISTS pk_diff_probe`);
        const declared = declaredModel(adapter);
        for (const sql of adapter.platform.getAddTablesDDL(declared)) await connection.run(sql);

        // As declared: the key is read back, under PostgreSQL's own name for it.
        const parsed = (await live()).getTable('pk_diff_probe');
        expect(parsed.getPrimaryKeys().map(v => v.name)).toEqual(['code']);
        expect(parsed.primaryKeyName).toBe('pk_diff_probe_pkey');
        expect(DatabaseComparator.computeDiff(await live(), declaredModel(adapter))).toBe(undefined);

        // The key moved to another column behind the entity's back.
        await connection.run(`ALTER TABLE pk_diff_probe DROP CONSTRAINT pk_diff_probe_pkey, ADD PRIMARY KEY (serial)`);
        const diff = DatabaseComparator.computeDiff(await live(), declaredModel(adapter));
        const table = diff!.modifiedTables[0];
        expect(table.addedPKColumns.map(v => v.name)).toEqual(['code']);
        expect(table.removedPKColumns.map(v => v.name)).toEqual(['serial']);

        const ddl = adapter.platform.getModifyDatabaseDDL(diff!, new MigrateOptions());
        expect(ddl.join('\n')).toContain('DROP CONSTRAINT "pk_diff_probe_pkey"');
        expect(ddl.join('\n')).toContain('ADD PRIMARY KEY ("code")');
        for (const sql of ddl) await connection.run(sql);
        expect(DatabaseComparator.computeDiff(await live(), declaredModel(adapter))).toBe(undefined);

        // No key at all is a difference too.
        await connection.run(`ALTER TABLE pk_diff_probe DROP CONSTRAINT pk_diff_probe_pkey`);
        const bare = DatabaseComparator.computeDiff(await live(), declaredModel(adapter));
        expect(bare!.modifiedTables[0].addedPKColumns.map(v => v.name)).toEqual(['code']);
        for (const sql of adapter.platform.getModifyDatabaseDDL(bare!, new MigrateOptions())) await connection.run(sql);
        expect(DatabaseComparator.computeDiff(await live(), declaredModel(adapter))).toBe(undefined);
    } finally {
        await connection.run(`DROP TABLE IF EXISTS pk_diff_probe`);
        connection.release();
        adapter.disconnect();
    }
});

/**
 * A partial index is read back WITH its predicate, so DDL written from the parsed
 * model — the way back of a migration — creates the same index, not a plain one.
 */
test('a partial index parsed from the database keeps its predicate in the DDL written from it', async () => {
    const adapter = adapterFromEnv();
    const connection = await adapter.connectionPool.getConnection();
    try {
        await connection.run(`DROP TABLE IF EXISTS pk_diff_probe`);
        for (const sql of adapter.platform.getAddTablesDDL(declaredModel(adapter))) await connection.run(sql);

        const model = new DatabaseModel([], adapter.getName());
        await new adapter.platform.schemaParserType(connection, adapter.platform).parse(model, ['pk_diff_probe']);
        const [index] = model.getTable('pk_diff_probe').indices;
        expect(index.partial).toBe(true);
        expect(index.where).toBe('(kind IS NOT NULL)');

        const ddl = adapter.platform.getAddIndexDDL(index);
        expect(ddl.endsWith('WHERE (kind IS NOT NULL)')).toBe(true);
        await connection.run(`DROP INDEX "${index.getName()}"`);
        await connection.run(ddl);
        const again = new DatabaseModel([], adapter.getName());
        await new adapter.platform.schemaParserType(connection, adapter.platform).parse(again, ['pk_diff_probe']);
        expect(DatabaseComparator.computeDiff(again, declaredModel(adapter))).toBe(undefined);
    } finally {
        await connection.run(`DROP TABLE IF EXISTS pk_diff_probe`);
        connection.release();
        adapter.disconnect();
    }
});
