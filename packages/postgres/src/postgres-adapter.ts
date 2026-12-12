/*
 * Deepkit Framework
 * Copyright (C) 2021 Deepkit UG, Marc J. Schmidt
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 *
 * You should have received a copy of the MIT License along with this program.
 */
import type { Pool, PoolClient, PoolConfig } from 'pg';
import pg from 'pg';

import { AbstractClassType, ClassType, DeepkitError, asyncOperation, empty } from '@deepkit/core';
import { Logger } from '@deepkit/logger';
import {
    DatabaseDeleteError,
    DatabaseError,
    DatabasePatchError,
    DatabasePersistenceChangeSet,
    DatabaseSession,
    DatabaseTransaction,
    DatabaseUpdateError,
    DeleteResult,
    OrmEntity,
    PatchResult,
    UniqueConstraintFailure,
    ensureDatabaseError,
    primaryKeyObjectConverter,
} from '@deepkit/orm';
import {
    DefaultPlatform,
    PreparedEntity,
    SQLConnection,
    SQLConnectionPool,
    SQLDatabaseAdapter,
    SQLDatabaseQuery,
    SQLDatabaseQueryFactory,
    SQLPersistence,
    SQLQueryModel,
    SQLQueryResolver,
    SQLStatement,
    SqlBuilder,
    asAliasName,
    getDeepTypeCaster,
    getPreparedEntity,
    prepareBatchUpdate,
    splitDotPath,
} from '@deepkit/sql';
import { FrameCategory, Stopwatch } from '@deepkit/stopwatch';
import {
    Changes,
    ReceiveType,
    ReflectionClass,
    ReflectionKind,
    ReflectionProperty,
    getPatchSerializeFunction,
    getSerializeFunction,
    resolvePath,
    resolveProperty,
} from '@deepkit/type';

import { parseConnectionString } from './config.js';
import { PostgresPlatform } from './postgres-platform.js';

/**
 * Converts a specific database error to a more specific error, if possible.
 */
function handleSpecificError(session: DatabaseSession, error: Error): Error {
    let cause: any = error;
    while (cause) {
        if (cause instanceof Error) {
            if (
                cause.message.includes('duplicate key value') &&
                'table' in cause &&
                'string' === typeof cause.table &&
                'detail' in cause &&
                'string' === typeof cause.detail
            ) {
                return new UniqueConstraintFailure(`${cause.message}: ${cause.detail}`, { cause: error });
            }
            cause = cause.cause;
        }
    }

    return error;
}

const scope = 'deepkit:orm:postgres';

export class PostgresStatement extends SQLStatement {
    protected released = false;

    constructor(
        protected logger: Logger,
        protected sql: string,
        protected client: PoolClient,
        protected stopwatch?: Stopwatch,
    ) {
        super();
    }

    async get(params: any[] = []) {
        const frame = this.stopwatch ? this.stopwatch.start('Query', FrameCategory.databaseQuery) : undefined;
        try {
            if (frame) frame.data({ sql: this.sql, sqlParams: params });
            this.logger.scoped(scope).debug(this.sql, params);
            //postgres driver does not maintain error.stack when they throw errors, so
            //we have to manually convert it using asyncOperation.
            const res = await asyncOperation<any>((resolve, reject) => {
                this.client.query(this.sql, params).then(resolve).catch(reject);
            });
            return res.rows[0];
        } catch (error: any) {
            error = ensureDatabaseError(error);
            this.logger.scoped(scope).debug(error, this.sql, params);
            throw error;
        } finally {
            if (frame) frame.end();
        }
    }

    async all(params: any[] = []) {
        const frame = this.stopwatch ? this.stopwatch.start('Query', FrameCategory.databaseQuery) : undefined;
        try {
            if (frame) frame.data({ sql: this.sql, sqlParams: params });
            this.logger.scoped(scope).debug(this.sql, params);
            //postgres driver does not maintain error.stack when they throw errors, so
            //we have to manually convert it using asyncOperation.
            const res = await asyncOperation<any>((resolve, reject) => {
                this.client.query(this.sql, params).then(resolve).catch(reject);
            });
            return res.rows;
        } catch (error: any) {
            error = ensureDatabaseError(error);
            this.logger.scoped(scope).debug(error, this.sql, params);
            throw error;
        } finally {
            if (frame) frame.end();
        }
    }

    release() {}
}

export class PostgresConnection extends SQLConnection {
    protected changes: number = 0;
    public lastReturningRows: any[] = [];

    /**
     * Set once the client reported an error while this connection held it: the
     * server ended the session, or the socket broke. Every later query on it is
     * refused by the driver, and the pool destroys the client on release.
     */
    public lost?: Error;

    /**
     * The client's `error` listener for the time of the checkout. The driver's pool
     * listens to a client only while it sits IDLE: it takes its own listener off
     * when it hands the client out. An `error` event nobody listens to is thrown
     * by Node — an uncaught exception of the process — so whoever holds the client
     * must listen. A lost connection usually reports twice (the server's last
     * word, then the socket closing); the first is the cause.
     */
    readonly onClientError = (error: Error): void => {
        if (this.lost) return;
        this.lost = error;
        this.pool.connectionLost(error, 'checked out');
    };

    constructor(
        protected pool: PostgresConnectionPool,
        public connection: PoolClient,
        logger: Logger,
        transaction?: DatabaseTransaction,
        stopwatch?: Stopwatch,
    ) {
        super(pool, logger, transaction, stopwatch);
    }

    async prepare(sql: string) {
        return new PostgresStatement(this.logger, sql, this.connection, this.stopwatch);
    }

    async run(sql: string, params: any[] = []) {
        const frame = this.stopwatch ? this.stopwatch.start('Query', FrameCategory.databaseQuery) : undefined;
        try {
            if (frame) frame.data({ sql, sqlParams: params });
            //postgres driver does not maintain error.stack when they throw errors, so
            //we have to manually convert it using asyncOperation.
            const res = await asyncOperation<any>((resolve, reject) => {
                this.connection.query(sql, params).then(resolve).catch(reject);
            });
            this.logger.scoped('deepkit:orm:postgres').debug(sql, params);
            this.lastReturningRows = res.rows;
            this.changes = res.rowCount;
        } catch (error: any) {
            error = ensureDatabaseError(error);
            this.logger.scoped('deepkit:orm:postgres').debug(error, sql, params);
            throw error;
        } finally {
            if (frame) frame.end();
        }
    }

    async getChanges(): Promise<number> {
        return this.changes;
    }
}

export type TransactionTypes = 'REPEATABLE READ' | 'READ COMMITTED' | 'SERIALIZABLE';

export class PostgresDatabaseTransaction extends DatabaseTransaction {
    connection?: PostgresConnection;

    setTransaction?: TransactionTypes;

    /**
     * This is the default for mysql databases.
     */
    repeatableRead(): this {
        this.setTransaction = 'REPEATABLE READ';
        return this;
    }

    readCommitted(): this {
        this.setTransaction = 'READ COMMITTED';
        return this;
    }

    serializable(): this {
        this.setTransaction = 'SERIALIZABLE';
        return this;
    }

    async begin() {
        if (!this.connection) return;
        const set = this.setTransaction ? 'SET TRANSACTION ISOLATION LEVEL ' + this.setTransaction + ';' : '';
        await this.connection.run(set + 'START TRANSACTION');
    }

    async commit() {
        if (!this.connection) return;
        if (this.ended) throw new DeepkitError('DK-PG001', 'Transaction ended already');

        await this.connection.run('COMMIT');
        this.ended = true;
        this.connection.release();
    }

    async rollback() {
        if (!this.connection) return;

        if (this.ended) throw new DeepkitError('DK-PG001', 'Transaction ended already');
        try {
            await this.connection.run('ROLLBACK');
        } catch (error: any) {
            // A ROLLBACK that fails leaves a client nobody can trust (most often its
            // connection is gone, and the server has rolled back by itself): the
            // pool destroys it instead of handing it out again.
            this.connection.lost ??= error;
            throw error;
        } finally {
            // Whatever the answer, the transaction is over and the client goes back.
            // Left checked out, it would hold a place in the pool for good.
            this.ended = true;
            this.connection.release();
        }
    }
}

/** Where a connection was when it was lost. */
export type PostgresConnectionHolder = 'idle' | 'checked out' | 'closing';

/**
 * What a pool can say about itself. The first three are the driver's own
 * counts at this moment. The last two are RUNNING TOTALS since the pool was
 * built, so a reader takes the difference between two reads: the mean wait of
 * an interval is `acquireWaitMs` over `acquired`, and it catches a queue that
 * formed and drained between two reads, which `waiting` alone cannot.
 */
export interface PostgresPoolStats {
    /** Clients the pool holds open, checked out or idle. */
    total: number;
    /** Open clients nobody holds. */
    idle: number;
    /** Callers queued for a client: every client is checked out and the pool is at its maximum. */
    waiting: number;
    /** Checkouts completed. A connection kept by a transaction counts once. */
    acquired: number;
    /** Milliseconds those checkouts spent waiting for a client, summed. */
    acquireWaitMs: number;
}

export class PostgresConnectionPool extends SQLConnectionPool {
    protected acquired = 0;
    protected acquireWaitMs = 0;

    constructor(
        protected pool: Pool,
        protected logger: Logger,
        stopwatch?: Stopwatch,
        /** Names the pool in what it logs. The database's name only — connection options hold the password. */
        protected database: string = '',
    ) {
        super(logger, stopwatch);
    }

    /**
     * A connection ended without us ending it: an administrator terminated the
     * backend, the server failed over, a proxy in front of it restarted. That is
     * an event of the connection, never of the process — the driver has dropped
     * the client (or will on release), and the next checkout opens a new one.
     *
     * Only the error's code and message are logged. The driver hangs the client on
     * an idle client's error (`error.client`), and the client holds the password.
     */
    connectionLost(error: Error, holder: PostgresConnectionHolder): void {
        const code = (error as { code?: unknown }).code;
        const reason = (typeof code === 'string' ? code + ' ' : '') + error.message;
        const message = `Postgres connection lost (database "${this.database}", ${holder}): ${reason}`;
        const logger = this.logger.scoped(scope);
        // While the pool is closing the connection was on its way out anyway.
        if (holder === 'closing') logger.debug(message);
        else logger.warn(message);
    }

    getStats(): PostgresPoolStats {
        return {
            total: this.pool.totalCount,
            idle: this.pool.idleCount,
            waiting: this.pool.waitingCount,
            acquired: this.acquired,
            acquireWaitMs: this.acquireWaitMs,
        };
    }

    async getConnection(transaction?: PostgresDatabaseTransaction): Promise<PostgresConnection> {
        //when a transaction object is given, it means we make the connection sticky exclusively to that transaction
        //and only release the connection when the transaction is commit/rollback is executed.

        if (transaction && transaction.connection) return transaction.connection;

        const askedAt = performance.now();
        const poolClient = await this.pool.connect();
        this.acquired++;
        this.acquireWaitMs += performance.now() - askedAt;
        this.activeConnections++;
        const connection = new PostgresConnection(this, poolClient, this.logger, transaction, this.stopwatch);
        poolClient.on('error', connection.onClientError);
        if (transaction) {
            transaction.connection = connection;
            try {
                await transaction.begin();
            } catch (error: any) {
                transaction.ended = true;
                connection.release();
                throw new DeepkitError('DK-PG002', 'Could not start transaction: ' + error, { cause: error });
            }
        }
        return connection;
    }

    release(connection: PostgresConnection) {
        //connections attached to a transaction are not automatically released.
        //only with commit/rollback actions
        if (connection.transaction && !connection.transaction.ended) return;

        super.release(connection);
        // The driver's pool puts its own listener back inside release(), in the same
        // tick: the client is never without one. A client that was lost while it
        // was held is released WITH its error, which makes the pool destroy it.
        connection.connection.removeListener('error', connection.onClientError);
        connection.connection.release(connection.lost);
    }
}

function typeSafeDefaultValue(property: ReflectionProperty): any {
    if (property.type.kind === ReflectionKind.string) return '';
    if (property.type.kind === ReflectionKind.number) return 0;
    if (property.type.kind === ReflectionKind.boolean) return false;
    if (property.type.kind === ReflectionKind.class && property.type.classType === Date) return false;

    return null;
}

export class PostgresPersistence extends SQLPersistence {
    constructor(
        protected platform: DefaultPlatform,
        public connectionPool: PostgresConnectionPool,
        session: DatabaseSession<any>,
    ) {
        super(platform, connectionPool, session);
    }

    override handleSpecificError(error: Error): Error {
        return handleSpecificError(this.session, error);
    }

    async batchUpdate<T extends OrmEntity>(
        entity: PreparedEntity,
        changeSets: DatabasePersistenceChangeSet<T>[],
    ): Promise<void> {
        const prepared = prepareBatchUpdate(this.platform, entity, changeSets);
        if (!prepared) return;

        const placeholderStrategy = new this.platform.placeholderStrategy();
        const params: any[] = [];
        const selects: string[] = [];
        const valuesValues: string[] = [];
        const valuesSetValues: string[] = [];
        const valuesNames: string[] = [];
        const valuesSetNames: string[] = [];
        for (const fieldName of prepared.changedFields) {
            valuesNames.push(fieldName);
            valuesSetNames.push('_changed_' + fieldName);
        }

        for (let i = 0; i < changeSets.length; i++) {
            params.push(prepared.primaryKeys[i]);
            let pkValue = entity.primaryKey.sqlTypeCast(placeholderStrategy.getPlaceholder());

            valuesValues.push(
                '(' +
                    pkValue +
                    ',' +
                    prepared.changedProperties
                        .map(property => {
                            params.push(prepared.values[property.name][i]);
                            return property.sqlTypeCast(placeholderStrategy.getPlaceholder());
                        })
                        .join(',') +
                    ')',
            );
        }

        for (let i = 0; i < changeSets.length; i++) {
            params.push(prepared.primaryKeys[i]);
            let valuesSetValueSql = entity.primaryKey.sqlTypeCast(placeholderStrategy.getPlaceholder());
            for (const fieldName of prepared.changedFields) {
                valuesSetValueSql += ', ' + prepared.valuesSet[fieldName][i];
            }
            valuesSetValues.push('(' + valuesSetValueSql + ')');
        }

        for (const i of prepared.changedFields) {
            const col = entity.fieldMap[i].columnNameEscaped;
            const colChanged = '_changed_' + i;
            if (prepared.aggregateSelects[i]) {
                const select: string[] = [];
                select.push('CASE');
                for (const item of prepared.aggregateSelects[i]) {
                    select.push(`WHEN _.${prepared.originPkField} = ${item.id} THEN ${item.sql}`);
                }

                select.push(`ELSE (CASE WHEN ${colChanged} = 0 THEN _origin.${col} ELSE _.${col} END) END as ${col}`);
                selects.push(select.join(' '));
            } else {
                //if(check, true, false) => COALESCE(NULLIF(check, true), false)
                selects.push(`(CASE WHEN ${colChanged} = 0 THEN _origin.${col} ELSE _.${col} END) as ${col}`);
            }
        }

        const returningSelect: string[] = [];
        returningSelect.push(prepared.tableName + '.' + prepared.pkField);
        if (!empty(prepared.setReturning)) {
            for (const i in prepared.setReturning) {
                returningSelect.push(prepared.tableName + '.' + this.platform.quoteIdentifier(i));
            }
        }

        const escapedValuesNames = valuesNames.map(v => entity.fieldMap[v].columnNameEscaped);

        const sql = `
              WITH _b(${prepared.originPkField}, ${escapedValuesNames.join(', ')}) AS (
                SELECT _.${prepared.originPkField}, ${selects.join(', ')} FROM
                    (VALUES ${valuesValues.join(', ')}) as _(${prepared.originPkField}, ${escapedValuesNames.join(', ')})
                    INNER JOIN (VALUES ${valuesSetValues.join(', ')}) as _set(${prepared.pkField}, ${valuesSetNames.join(', ')}) ON (_.${prepared.originPkField} = _set.${prepared.pkField})
                    INNER JOIN ${prepared.tableName} as _origin ON (_origin.${prepared.pkField} = _.${prepared.originPkField})
              )
              UPDATE ${prepared.tableName}
              SET ${prepared.setNames.join(', ')}
              FROM _b
              WHERE ${prepared.tableName}.${prepared.pkField} = _b.${prepared.originPkField}
              RETURNING ${returningSelect.join(', ')};
        `;

        try {
            const connection = await this.getConnection(); //will automatically be released in SQLPersistence
            const result = await connection.execAndReturnAll(sql, params);
            for (const returning of result) {
                const r = prepared.assignReturning[returning[prepared.pkName]];
                if (!r) continue;

                for (const name of r.names) {
                    r.item[name] = returning[name];
                }
            }
        } catch (error: any) {
            const reflection = ReflectionClass.from(entity.type);
            error = new DatabaseUpdateError(
                reflection,
                changeSets,
                `Could not update ${reflection.getClassName()} in database`,
                { cause: error },
            );
            throw this.handleSpecificError(error);
        }
    }

    protected async populateAutoIncrementFields<T>(classSchema: ReflectionClass<T>, items: T[]) {
        const autoIncrement = classSchema.getAutoIncrement();
        if (!autoIncrement) return;
        const connection = await this.getConnection(); //will automatically be released in SQLPersistence

        //We adjusted the INSERT SQL with additional RETURNING which returns all generated
        //auto-increment values. We read the result and simply assign the value.
        const name = autoIncrement.name;
        const insertedRows = connection.lastReturningRows;
        if (!insertedRows.length) return;

        for (let i = 0; i < items.length; i++) {
            items[i][name] = insertedRows[i][name];
        }
    }

    protected getInsertSQL(classSchema: ReflectionClass<any>, fields: string[], values: string[]): string {
        const entity = getPreparedEntity(this.session.adapter as SQLDatabaseAdapter, classSchema);
        const autoIncrement = classSchema.getAutoIncrement();
        // RETURNING must reference the auto-increment's DB COLUMN name (honours
        // `DatabaseField<{name}>`), aliased back to the PROPERTY name so
        // `populateAutoIncrementFields` reads it by `autoIncrement.name`. Without the
        // alias a renamed auto-increment column produces `RETURNING "propName"` for a
        // column that doesn't exist — same class of bug as the renamed-PK fix in delete().
        let returning = '';
        if (autoIncrement) {
            const column = entity.fieldMap[autoIncrement.name].columnNameEscaped;
            const alias = this.platform.quoteIdentifier(autoIncrement.name);
            returning = column === alias ? ` RETURNING ${column}` : ` RETURNING ${column} AS ${alias}`;
        }

        if (fields.length === 0) {
            // All-defaults insert: reference the PK by its DB column name too.
            fields.push(entity.fieldMap[classSchema.getPrimary().name].columnNameEscaped);
            values.fill('DEFAULT');
        }

        return `INSERT INTO ${this.platform.getTableIdentifier(classSchema)} (${fields.join(', ')}) VALUES (${values.join('), (')}) ${returning}`;
    }
}

export class PostgresSQLQueryResolver<T extends OrmEntity> extends SQLQueryResolver<T> {
    async delete(model: SQLQueryModel<T>, deleteResult: DeleteResult<T>): Promise<void> {
        const primaryKey = this.classSchema.getPrimary();
        // Use the PK's DB COLUMN name (honours `DatabaseField<{name}>`), not the property name —
        // otherwise a renamed primary key produces `RETURNING tbl.propName` for a column that
        // doesn't exist. `pkAlias` aliases the returned column back to the property name so the
        // result rows are still keyed by `primaryKey.name`. Deepkit ORM is single-primary-key by
        // design (composite PKs are deliberately unsupported — see docs/orm/composite-primary-key),
        // so a single-column join is correct; natural keys are modelled as a surrogate PK + a
        // UNIQUE index, and the delete filters on that index, never on the PK columns directly.
        const entity = getPreparedEntity(this.session.adapter as SQLDatabaseAdapter, this.classSchema);
        const pkField = entity.fieldMap[primaryKey.name].columnNameEscaped;
        const pkAlias = this.platform.quoteIdentifier(primaryKey.name);
        const primaryKeyConverted = primaryKeyObjectConverter(
            this.classSchema,
            this.platform.serializer.deserializeRegistry,
        );

        const sqlBuilder = new SqlBuilder(this.adapter);
        const tableName = this.platform.getTableIdentifier(this.classSchema);
        // A partitioned table: the rows are found by primary key AND partition key, so
        // a filter on the partition key reaches the delete itself, not only the select.
        const partitionColumns = entity.partitionFields.map(v => v.columnNameEscaped);
        const select = sqlBuilder.select(this.classSchema, model, {
            select: [pkField, ...partitionColumns].map(v => `${tableName}.${v}`),
        });
        const samePartition = partitionColumns.map(v => ` AND ${tableName}.${v} = _.${v}`).join('');

        const connection = await this.connectionPool.getConnection(this.session.assignedTransaction);
        try {
            const sql = `
                WITH _ AS (${select.sql})
                DELETE
                FROM ${tableName} USING _
                WHERE ${tableName}.${pkField} = _.${pkField}${samePartition}
                RETURNING ${tableName}.${pkField} AS ${pkAlias}
            `;

            const rows = await connection.execAndReturnAll(sql, select.params);
            deleteResult.modified = rows.length;
            for (const row of rows) {
                deleteResult.primaryKeys.push(primaryKeyConverted(row[primaryKey.name]));
            }
        } catch (error: any) {
            error = new DatabaseDeleteError(this.classSchema, 'Could not delete in database', { cause: error });
            error.query = model;
            throw this.handleSpecificError(error);
        } finally {
            connection.release();
        }
    }

    override handleSpecificError(error: Error): Error {
        return handleSpecificError(this.session, error);
    }

    async patch(model: SQLQueryModel<T>, changes: Changes<T>, patchResult: PatchResult<T>): Promise<void> {
        const select: string[] = [];
        const selectParams: any[] = [];
        const entity = getPreparedEntity(this.session.adapter as SQLDatabaseAdapter, this.classSchema);
        const tableName = entity.tableNameEscaped;
        const primaryKey = this.classSchema.getPrimary();
        // PK's DB COLUMN name (honours `DatabaseField<{name}>`); `primaryKey.name` is the property
        // name and is kept only as the CTE/returning alias so result rows stay keyed by it.
        const pkColumn = entity.fieldMap[primaryKey.name].columnNameEscaped;
        const primaryKeyConverted = primaryKeyObjectConverter(
            this.classSchema,
            this.platform.serializer.deserializeRegistry,
        );

        const fieldsSet: { [name: string]: 1 } = {};
        const aggregateFields: { [name: string]: { converted: (v: any) => any } } = {};

        const patchSerialize = getPatchSerializeFunction(
            this.classSchema.type,
            this.platform.serializer.serializeRegistry,
        );
        const $set = changes.$set ? patchSerialize(changes.$set, undefined) : undefined;
        const set: string[] = [];

        if ($set)
            for (const i in $set) {
                if (!$set.hasOwnProperty(i)) continue;
                if ($set[i] === undefined || $set[i] === null) {
                    set.push(`${entity.fieldMap[i]?.columnNameEscaped ?? this.platform.quoteIdentifier(i)} = NULL`);
                } else {
                    fieldsSet[i] = 1;
                    select.push(`$${selectParams.length + 1} as ${this.platform.quoteIdentifier(asAliasName(i))}`);
                    selectParams.push($set[i]);
                }
            }

        if (changes.$unset)
            for (const i in changes.$unset) {
                if (!changes.$unset.hasOwnProperty(i)) continue;
                fieldsSet[i] = 1;
                select.push(`NULL as ${this.platform.quoteIdentifier(i)}`);
            }

        for (const i of model.returning) {
            aggregateFields[i] = {
                // resolvePath() returns the property/propertySignature wrapper; value-level
                // annotations (e.g. UUID → binary) live on its inner type, so unwrap before
                // building the deserializer or the raw DB Buffer is returned verbatim.
                converted: getSerializeFunction(
                    resolveProperty(resolvePath(i, this.classSchema.type)),
                    this.platform.serializer.deserializeRegistry,
                ),
            };
            select.push(`(${this.platform.quoteIdentifier(i)} ) as ${this.platform.quoteIdentifier(i)}`);
        }

        if (changes.$inc)
            for (const i in changes.$inc) {
                if (!changes.$inc.hasOwnProperty(i)) continue;
                fieldsSet[i] = 1;
                aggregateFields[i] = {
                    converted: getSerializeFunction(
                        resolvePath(i, this.classSchema.type),
                        this.platform.serializer.serializeRegistry,
                    ),
                };
                const sqlTypeCast = getDeepTypeCaster(entity, i);
                select.push(
                    `(${sqlTypeCast('(' + this.platform.getColumnAccessor('', i) + ')')} + ${this.platform.quoteValue(changes.$inc[i])}) as ${this.platform.quoteIdentifier(asAliasName(i))}`,
                );
            }

        for (const i in fieldsSet) {
            if (i.includes('.')) {
                let [firstPart, secondPart] = splitDotPath(i);
                const path = '{' + secondPart.replace(/\./g, ',').replace(/[\]\[]/g, '') + '}';
                set.push(
                    `${this.platform.quoteIdentifier(firstPart)} = jsonb_set(${this.platform.quoteIdentifier(firstPart)}, '${path}', to_jsonb(_b.${this.platform.quoteIdentifier(asAliasName(i))}))`,
                );
            } else {
                const property = entity.fieldMap[i];
                const ref = '_b.' + this.platform.quoteIdentifier(asAliasName(i));
                set.push(`${property.columnNameEscaped} = ${property.sqlTypeCast(ref)}`);
            }
        }
        // `bPrimaryKey` is the CTE (`_b`) alias for the PK; it stays property-named so the SET
        // join below is self-consistent. The source read, however, must come from the real PK
        // column (`pkColumn`).
        let bPrimaryKey = primaryKey.name;
        //we need a different name because primaryKeys could be updated as well
        if (fieldsSet[primaryKey.name]) {
            select.unshift(`${pkColumn} as ${this.platform.quoteIdentifier('__' + primaryKey.name)}`);
            bPrimaryKey = '__' + primaryKey.name;
        } else {
            select.unshift(`${pkColumn} as ${this.platform.quoteIdentifier(primaryKey.name)}`);
        }

        // A partitioned table: join on the partition key too (see `delete`). It is read
        // under a name of its own, because a patch may set the partition key itself.
        let samePartition = '';
        for (const field of entity.partitionFields) {
            const alias = this.platform.quoteIdentifier('__partition_' + field.name);
            select.unshift(`${field.columnNameEscaped} as ${alias}`);
            samePartition += ` AND ${tableName}.${field.columnNameEscaped} = _b.${alias}`;
        }

        const returningSelect: string[] = [];
        returningSelect.push(`${tableName}.${pkColumn} as ${this.platform.quoteIdentifier(primaryKey.name)}`);

        if (!empty(aggregateFields)) {
            for (const i in aggregateFields) {
                returningSelect.push(this.platform.getColumnAccessor(tableName, i));
            }
        }

        const sqlBuilder = new SqlBuilder(this.adapter, selectParams);
        const selectSQL = sqlBuilder.select(this.classSchema, model, { select });

        const sql = `
            WITH _b AS (${selectSQL.sql})
            UPDATE
                ${tableName}
            SET ${set.join(', ')}
            FROM _b
            WHERE ${tableName}.${pkColumn} = _b.${this.platform.quoteIdentifier(bPrimaryKey)}${samePartition}
                RETURNING ${returningSelect.join(', ')}
        `;

        const connection = await this.connectionPool.getConnection(this.session.assignedTransaction);
        try {
            const result = await connection.execAndReturnAll(sql, selectSQL.params);

            patchResult.modified = result.length;
            for (const i in aggregateFields) {
                patchResult.returning[i] = [];
            }

            for (const returning of result) {
                patchResult.primaryKeys.push(primaryKeyConverted(returning[primaryKey.name]));
                for (const i in aggregateFields) {
                    patchResult.returning[i].push(aggregateFields[i].converted(returning[i]));
                }
            }
        } catch (error: any) {
            error = new DatabasePatchError(
                this.classSchema,
                model,
                changes,
                `Could not patch ${this.classSchema.getClassName()} in database`,
                { cause: error },
            );
            throw this.handleSpecificError(error);
        } finally {
            connection.release();
        }
    }
}

export class PostgresSQLDatabaseQuery<T extends OrmEntity> extends SQLDatabaseQuery<T> {}

export class PostgresSQLDatabaseQueryFactory extends SQLDatabaseQueryFactory {
    createQuery<T extends OrmEntity>(
        type?: ReceiveType<T> | ClassType<T> | AbstractClassType<T> | ReflectionClass<T>,
    ): PostgresSQLDatabaseQuery<T> {
        return new PostgresSQLDatabaseQuery<T>(
            ReflectionClass.from(type),
            this.databaseSession,
            new PostgresSQLQueryResolver<T>(
                this.connectionPool,
                this.platform,
                ReflectionClass.from(type),
                this.databaseSession.adapter,
                this.databaseSession,
            ),
        );
    }
}

/**
 * int8 (BIGINT) arrives from the wire as a string and stays a string: parsing
 * to number silently corrupts values above Number.MAX_SAFE_INTEGER (snowflake
 * ids, large sequences), and a value-dependent number|string parser makes the
 * runtime type non-deterministic. The property's declared type decides instead:
 * the ORM deserializer coerces the string into `number`/`bigint` properties
 * during hydration, and `string` properties stay lossless. Internal consumers
 * that bypass hydration convert explicitly (e.g. count() does Number(row.count)).
 */
function parseInt8AsString(value: string): string {
    return value;
}

/**
 * Keep json/jsonb columns as the raw JSON TEXT the wire delivers, instead of pg's
 * default `JSON.parse`. The SQL serializer's deserialize contract is text-based
 * (`typeof v === 'string' ? JSON.parse(v) : v`): handing it pre-parsed values silently
 * breaks scalar JSON columns — a jsonb string `"hi"` auto-parses to `hi`, which the
 * deserializer would then re-`JSON.parse` and throw on; and it would corrupt a stored
 * string `"42"` into the number `42`. Returning raw text lets the deserializer parse
 * once, losslessly, preserving the scalar/object distinction for every column shape.
 */
function keepJsonAsText(value: string): string {
    return value;
}

export class PostgresDatabaseAdapter extends SQLDatabaseAdapter {
    protected options: PoolConfig;
    protected pool: pg.Pool;
    public connectionPool: PostgresConnectionPool;
    public platform = new PostgresPlatform();
    closed = false;

    /** The clients whose socket is open: from the pool's `connect` to its `remove`. */
    protected openClients = new Set<PoolClient>();
    protected whenNoClients: (() => void)[] = [];
    protected closing?: Promise<void>;

    constructor(options: PoolConfig | string, additional: Partial<PoolConfig> = {}) {
        super();
        const defaults: PoolConfig = {};
        options = 'string' === typeof options ? parseConnectionString(options) : options;
        this.options = Object.assign(defaults, options, additional);
        // Type parsers are scoped to THIS pool. Setting them via
        // pg.types.setTypeParser() mutates pg's module-global registry and
        // changes parsing for every other pg.Pool in the same process.
        if (!this.options.types) {
            this.options.types = {
                getTypeParser: (oid: number, format?: any) => {
                    if (oid === 1700) return parseFloat;
                    if (oid === 20) return parseInt8AsString;
                    if (oid === 114 || oid === 3802) return keepJsonAsText; // json / jsonb
                    return pg.types.getTypeParser(oid as any, format);
                },
            } as any;
        }
        this.pool = new pg.Pool(this.options);
        this.connectionPool = new PostgresConnectionPool(
            this.pool,
            this.logger,
            this.stopwatch,
            databaseNameOf(this.options),
        );
        // The driver's pool reports an IDLE client that errored as an `error` event
        // of the pool, after it has removed the client. Without a listener Node
        // throws that event: one terminated backend took the whole process down.
        // The listener stays for the pool's whole life — a client that is being
        // closed by disconnect() reports here too.
        this.pool.on('error', error => {
            this.connectionPool.connectionLost(error, this.closed ? 'closing' : 'idle');
        });
        this.pool.on('connect', client => {
            this.openClients.add(client);
        });
        this.pool.on('remove', client => {
            this.openClients.delete(client);
            if (this.openClients.size > 0) return;
            for (const resolve of this.whenNoClients.splice(0)) resolve();
        });
    }

    setLogger(logger: Logger) {
        this.logger = logger;
        this.connectionPool.setLogger(logger);
    }

    setStopwatch(stopwatch?: Stopwatch) {
        super.setStopwatch(stopwatch);
        // The pool captured `this.stopwatch` (undefined) at construction, and
        // every query frame is started by the connections it hands out.
        this.connectionPool.setStopwatch(stopwatch);
    }

    getName(): string {
        return 'postgres';
    }

    getSchemaName(): string {
        //todo extract schema name from connection options. This acts as default when a table has no schemaName defined.
        return '';
    }

    createPersistence(session: DatabaseSession<this>): SQLPersistence {
        return new PostgresPersistence(this.platform, this.connectionPool, session);
    }

    createTransaction(session: DatabaseSession<this>): PostgresDatabaseTransaction {
        return new PostgresDatabaseTransaction();
    }

    queryFactory(session: DatabaseSession<any>): SQLDatabaseQueryFactory {
        return new PostgresSQLDatabaseQueryFactory(this.connectionPool, this.platform, session);
    }

    /**
     * STARTS the close and returns. Nothing here waits: the connections are still
     * closing when this returns. A caller that must know they are gone — one that
     * drops the database next, or measures what is left — awaits `close()`.
     */
    disconnect(force?: boolean): void {
        this.close().catch(error => {
            this.logger
                .scoped(scope)
                .error(`Postgres pool (database "${databaseNameOf(this.options)}") failed to close:`, error);
        });
    }

    /**
     * Closes the pool, and resolves once every connection it had open is CLOSED —
     * the socket has ended, so the server has no session of this pool left.
     *
     * The driver's own `pool.end()` does not say that: it resolves as soon as the
     * clients are off its list, while their sockets are still closing. So this
     * follows the pool's `connect` / `remove` events, which bracket a client's
     * socket.
     *
     * A connection that is checked out is closed when its holder releases it, and
     * this waits for that. It waits for the server too: against one that no longer
     * answers, the caller bounds the wait. Safe to call more than once, and after
     * `disconnect()` — every call waits for the same close.
     */
    close(): Promise<void> {
        if (!this.closing) {
            this.closed = true;
            this.closing = this.pool.end().then(() => {
                if (this.openClients.size === 0) return;
                return new Promise<void>(resolve => {
                    this.whenNoClients.push(resolve);
                });
            });
        }
        return this.closing;
    }
}

function databaseNameOf(options: PoolConfig): string {
    if (options.database) return options.database;
    if (options.connectionString) return parseConnectionString(options.connectionString).database || '';
    return '';
}
