import { test } from 'node:test';

import { Database, DatabaseEntityRegistry } from '@deepkit/orm';
import { expect } from '@deepkit/run/expect';
import { DatabaseComparator, DatabaseModel, sql } from '@deepkit/sql';
import { AutoIncrement, DatabaseField, PrimaryKey, entity } from '@deepkit/type';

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

/**
 * A table PARTITIONED by tenant (`entity.partitionBy`). The ORM's key stays `id`; the
 * database's PRIMARY KEY is `(org_id, id)`, and the one unique index names the
 * partition key, as PostgreSQL requires.
 */
@(entity.name('partitionProbe').collection('partition_probe').partitionBy('list', ['orgId']).index(['orgId', 'itemId'], { unique: true }).index(['orgId', 'groupId']))
class Probe {
    id: bigint & PrimaryKey & AutoIncrement = 0n;
    orgId: string & DatabaseField<{ name: 'org_id'; type: 'bigint'; noDefault: true }> = '';
    groupId: string & DatabaseField<{ name: 'group_id'; type: 'bigint'; noDefault: true }> = '';
    itemId: string & DatabaseField<{ name: 'item_id'; type: 'bigint'; noDefault: true }> = '';
    value: number = 0;
}

type ProbeRow = Omit<Probe, 'id'>;
const row = (orgId: string, itemId: string, value: number): ProbeRow => ({ orgId, groupId: '7', itemId, value });

const declaredModel = (adapter: PostgresDatabaseAdapter) => {
    const declared = new DatabaseModel([], adapter.getName());
    adapter.platform.createTables(DatabaseEntityRegistry.from([Probe]), declared);
    return declared;
};

test('a partitioned entity is created PARTITION BY its key, with the key in the primary key', () => {
    const adapter = adapterFromEnv();
    try {
        const table = declaredModel(adapter).getTable('partition_probe');
        const ddl = adapter.platform.getCreateTableDDL(table);
        expect(ddl).toContain('PRIMARY KEY ("org_id", "id")');
        expect(ddl.endsWith(') PARTITION BY LIST ("org_id")')).toBe(true);
        expect(ddl).toContain('"id" BIGSERIAL');
    } finally {
        adapter.disconnect();
    }
});

test('a unique index of a partitioned entity must name the partition key', () => {
    @(entity.collection('partition_bad').partitionBy('list', ['orgId']).index(['itemId'], { unique: true }))
    class Bad {
        id: number & PrimaryKey & AutoIncrement = 0;
        orgId: number = 0;
        itemId: number = 0;
    }
    const adapter = adapterFromEnv();
    try {
        let message = '';
        try {
            adapter.platform.createTables(DatabaseEntityRegistry.from([Bad]), new DatabaseModel([], adapter.getName()));
        } catch (error: any) {
            message = `${error.code} ${error.message}`;
        }
        expect(message).toContain('DK-SQL016');
        expect(message).toContain('must include its partition key (orgId)');
    } finally {
        adapter.disconnect();
    }
});

test('the schema read back from a partitioned table diffs empty, and its partitions are no tables of the model', async () => {
    const adapter = adapterFromEnv();
    const connection = await adapter.connectionPool.getConnection();
    const live = async (limit?: string[]) => {
        const model = new DatabaseModel([], adapter.getName());
        await new adapter.platform.schemaParserType(connection, adapter.platform).parse(model, limit);
        return model;
    };
    try {
        await connection.run(`DROP TABLE IF EXISTS partition_probe CASCADE`);
        for (const ddl of adapter.platform.getAddTablesDDL(declaredModel(adapter))) await connection.run(ddl);
        await connection.run(`CREATE TABLE partition_probe_o1 PARTITION OF partition_probe FOR VALUES IN (1)`);
        await connection.run(`CREATE TABLE partition_probe_o2 PARTITION OF partition_probe FOR VALUES IN (2)`);

        // Named, because other suites create and drop tables in this database meanwhile.
        const parsed = await live(['partition_probe', 'partition_probe_o1', 'partition_probe_o2']);
        expect(parsed.hasTable('partition_probe')).toBe(true);
        expect(parsed.hasTable('partition_probe_o1')).toBe(false);
        expect(parsed.hasTable('partition_probe_o2')).toBe(false);
        const table = parsed.getTable('partition_probe');
        expect(table.partition?.strategy).toBe('list');
        expect(table.partition?.columns.map(v => v.name)).toEqual(['org_id']);

        expect(DatabaseComparator.computeDiff(await live(['partition_probe']), declaredModel(adapter))).toBe(undefined);

        // The same columns and indexes in a PLAIN table are another table: the only DDL
        // that reaches the declaration makes it again.
        await connection.run(`DROP TABLE partition_probe CASCADE`);
        await connection.run(`CREATE TABLE partition_probe ("id" BIGSERIAL, "org_id" bigint NOT NULL, "group_id" bigint NOT NULL, "item_id" bigint NOT NULL, "value" double precision NOT NULL, PRIMARY KEY ("id"))`);
        const diff = DatabaseComparator.computeDiff(await live(['partition_probe']), declaredModel(adapter));
        expect(diff!.modifiedTables[0].partitionChanged).toBe(true);
        const ddl = adapter.platform.getModifyDatabaseDDL(diff!, { isDropSchema: () => false, isIndex: () => true, isDropIndex: () => true, isForeignKey: () => true } as any);
        expect(ddl.some(v => v.startsWith('DROP TABLE'))).toBe(true);
        expect(ddl.some(v => v.includes('PARTITION BY LIST ("org_id")'))).toBe(true);
    } finally {
        await connection.run(`DROP TABLE IF EXISTS partition_probe CASCADE`);
        connection.release();
        adapter.disconnect();
    }
});

test('upsert, delete and patch of a partitioned entity reach ONE partition when the filter names the key', async () => {
    const adapter = adapterFromEnv();
    const database = new Database(adapter, [Probe]);
    const setup = await adapter.connectionPool.getConnection();
    try {
        await setup.run(`DROP TABLE IF EXISTS partition_probe CASCADE`);
        for (const ddl of adapter.platform.getAddTablesDDL(declaredModel(adapter))) await setup.run(ddl);
        await setup.run(`CREATE TABLE partition_probe_o1 PARTITION OF partition_probe FOR VALUES IN (1)`);
        await setup.run(`CREATE TABLE partition_probe_o2 PARTITION OF partition_probe FOR VALUES IN (2)`);
        setup.release();

        const upsert = (rows: ProbeRow[]) => database.query(Probe).insertOrUpdate(rows, { on: ['orgId', 'itemId'], update: ['value'] });
        await upsert([row('1', '10', 1), row('1', '11', 1), row('2', '10', 1), row('2', '11', 1)]);
        await upsert([row('1', '10', 5)]);
        const valuesOf = async (orgId: string) => (await database.query(Probe).filter({ orgId }).orderBy('itemId').find()).map(v => `${v.itemId}=${v.value}`);
        expect(await valuesOf('1')).toEqual(['10=5', '11=1']);
        expect(await valuesOf('2')).toEqual(['10=1', '11=1']);

        // The locks a statement holds say which partitions it touched: a partition the
        // planner pruned is never locked. Org 2's partition must stay untouched.
        const locksOnOther = async (run: (session: ReturnType<typeof database.createSession>) => Promise<unknown>) => {
            const session = database.createSession();
            session.useTransaction();
            try {
                await run(session);
                const rows = await session.raw(sql`SELECT count(*)::int AS locks FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation' AND relation = 'partition_probe_o2'::regclass`).find();
                await session.commit();
                return (rows[0] as { locks: number }).locks;
            } catch (error) {
                await session.rollback();
                throw error;
            }
        };

        expect(await locksOnOther(session => session.query(Probe).filter({ orgId: '1', itemId: '11' }).deleteMany())).toBe(0);
        expect(await valuesOf('1')).toEqual(['10=5']);
        expect(await valuesOf('2')).toEqual(['10=1', '11=1']);

        expect(await locksOnOther(session => session.query(Probe).filter({ orgId: '1', itemId: '10' }).patchMany({ value: 9 }))).toBe(0);
        expect(await valuesOf('1')).toEqual(['10=9']);
        expect(await valuesOf('2')).toEqual(['10=1', '11=1']);

        // Without the key the statement is still right: the primary key is unique across partitions.
        expect(await locksOnOther(session => session.query(Probe).filter({ itemId: '10' }).deleteMany())).toBeGreaterThan(0);
        expect(await valuesOf('1')).toEqual([]);
        expect(await valuesOf('2')).toEqual(['11=1']);
    } finally {
        const cleanup = await adapter.connectionPool.getConnection();
        await cleanup.run(`DROP TABLE IF EXISTS partition_probe CASCADE`);
        cleanup.release();
        adapter.disconnect();
    }
});
