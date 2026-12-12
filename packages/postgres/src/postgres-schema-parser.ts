/*
 * Deepkit Framework
 * Copyright (C) 2021 Deepkit UG, Marc J. Schmidt
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 *
 * You should have received a copy of the MIT License along with this program.
 */
import { isNumeric } from '@deepkit/core';
import { Column, DatabaseModel, ForeignKey, SchemaParser, Table, parseType } from '@deepkit/sql';

export class PostgresSchemaParser extends SchemaParser {
    /**
     * information_schema reports the verbose SQL-standard spelling while entity
     * definitions (and PostgresPlatform.addType) use the Postgres short alias.
     * Both name the SAME type, but the migration comparator matches type strings
     * verbatim — without normalization every `timestamptz` column diffs as
     * "changed" forever, emitting no-op `ALTER … TYPE` statements on each
     * `migration:create` run.
     */
    protected static readonly typeAliases: { [verbose: string]: string } = {
        'timestamp without time zone': 'timestamp',
        'timestamp with time zone': 'timestamptz',
        'time without time zone': 'time',
        'time with time zone': 'timetz',
        'character varying': 'varchar',
    };

    static normalizeType(dataType: string): string {
        return PostgresSchemaParser.typeAliases[dataType.trim().toLowerCase()] || dataType;
    }

    protected defaultPrecisions = {
        char: 1,
        character: 1,
        integer: 32,
        real: 24,
        bigint: 64,
        smallint: 16,
        'double precision': 53,
    };

    protected numberTypes: string[] = [
        'smallint',
        'integer',
        'bigint',
        'real',
        'double precision',
        'decimal',
        'numeric',
        'smallserial',
        'serial',
        'bigserial',
    ];

    async parse(database: DatabaseModel, limitTableNames?: string[]) {
        await this.parseTables(database, limitTableNames);

        for (const table of database.tables) {
            await this.addColumns(table);
            await this.addPartition(table);
            await this.addPrimaryKey(table);
        }

        for (const table of database.tables) {
            await this.addIndexes(table);
            await this.addForeignKeys(database, table);
        }
    }

    /**
     * Whether the table is partitioned, and by which key (`pg_partitioned_table`).
     * `partattrs` holds the key's column numbers; a key over an expression has a 0
     * there and is not a key an entity can declare, so it is left unread.
     */
    protected async addPartition(table: Table) {
        const oid = `'"${table.schemaName || 'public'}"."${table.getName()}"'::regclass`;
        const rows = await this.connection.execAndReturnAll(`
            SELECT p.partstrat AS strategy, a.attname AS column_name
            FROM pg_partitioned_table p
            CROSS JOIN LATERAL unnest(p.partattrs::int2[]) WITH ORDINALITY AS k(attnum, position)
            JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = k.attnum
            WHERE p.partrelid = ${oid}
            ORDER BY k.position
        `);
        if (!rows.length) return;
        const strategies: { [code: string]: 'list' | 'hash' | 'range' } = { l: 'list', h: 'hash', r: 'range' };
        table.partition = {
            strategy: strategies[rows[0].strategy],
            columns: rows.map((row: { column_name: string }) => table.getColumn(row.column_name)),
        };
    }

    /**
     * The table's PRIMARY KEY constraint: its columns and the name the database gave
     * it (`<table>_pkey` unless it was named). For a partitioned table the constraint
     * holds the partition key too; every column of it is marked, and the model's
     * `getPrimaryKeyConstraintColumns()` reads the same list a declaration yields.
     */
    protected async addPrimaryKey(table: Table) {
        const oid = `'"${table.schemaName || 'public'}"."${table.getName()}"'::regclass`;
        const rows = await this.connection.execAndReturnAll(`
            SELECT a.attname AS column_name, cls.relname AS constraint_name
            FROM pg_index idx
            JOIN pg_class cls ON cls.oid = idx.indexrelid
            CROSS JOIN LATERAL unnest(idx.indkey::int2[]) WITH ORDINALITY AS k(attnum, position)
            JOIN pg_attribute a ON a.attrelid = idx.indrelid AND a.attnum = k.attnum
            WHERE idx.indrelid = ${oid} AND idx.indisprimary
            ORDER BY k.position
        `);
        for (const row of rows) {
            table.getColumn(row.column_name).isPrimaryKey = true;
            table.primaryKeyName = row.constraint_name;
        }
    }

    protected async addIndexes(table: Table) {
        const oid = `'"${table.schemaName || 'public'}"."${table.getName()}"'::regclass`;

        const indexes = await this.connection.execAndReturnAll(`
        SELECT DISTINCT ON (cls.relname) cls.relname as idxname, indkey, idx.indisunique as unique,
               EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = idx.indexrelid) as constraint_backed,
               idx.indpred IS NOT NULL as partial, pg_get_expr(idx.indpred, idx.indrelid) as predicate,
               idx.indexprs IS NOT NULL as expressions, am.amname as method
        FROM pg_index idx
                 JOIN pg_class cls ON cls.oid = indexrelid
                 JOIN pg_am am ON am.oid = cls.relam
        WHERE indrelid = ${oid}
          AND NOT indisprimary
        ORDER BY cls.relname
        `);

        for (const row of indexes) {
            if (!row.idxname) continue;
            const index = table.addIndex(row.idxname, row.unique);
            // Whether Postgres will let this go through DROP INDEX or only through its constraint.
            index.isConstraint = row.constraint_backed === true;
            // What the column list cannot say — the rename heuristic must not match these
            // to a plain declared index (`IndexComparator.isRename`).
            index.partial = row.partial === true;
            // The predicate as the database spells it (`(link_item_id IS NOT NULL)`): not
            // compared with a declared one — the flag above and the index's name are — but
            // DDL written from this model (a migration's way back) creates the same index.
            index.where = row.partial === true ? String(row.predicate ?? '') : '';
            index.hasExpressions = row.expressions === true;
            index.method = row.method === 'btree' ? '' : String(row.method ?? '');

            const attnums = row.indkey.split(' ');
            for (const attnum of attnums) {
                const column = await this.connection.execAndReturnSingle(`
                    SELECT a.attname
                    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
                    WHERE c.oid = ${oid} AND a.attnum = ${attnum} AND NOT a.attisdropped
                    ORDER BY a.attnum
                `);
                if (!column || !column.attname) continue;
                index.addColumn(column.attname);
            }
        }
    }

    protected async addForeignKeys(database: DatabaseModel, table: Table) {
        const rows = await this.connection.execAndReturnAll(`
        select kcu.table_name      as table_name,
               kcu.constraint_name as constraint_name,
               rel_kcu.table_name  as referenced_table_name,
               rel_kcu.constraint_schema  as referenced_schema_name,
               kcu.column_name     as column_name,
               rel_kcu.column_name as referenced_column_name,
               kcu.constraint_name,
               rco.update_rule,
               rco.delete_rule
        from information_schema.table_constraints tco
                 join information_schema.key_column_usage kcu
                      on tco.constraint_schema = kcu.constraint_schema
                          and tco.constraint_name = kcu.constraint_name
                 join information_schema.referential_constraints rco
                      on tco.constraint_schema = rco.constraint_schema
                          and tco.constraint_name = rco.constraint_name
                 join information_schema.key_column_usage rel_kcu
                      on rco.unique_constraint_schema = rel_kcu.constraint_schema
                          and rco.unique_constraint_name = rel_kcu.constraint_name
                          and kcu.ordinal_position = rel_kcu.ordinal_position
        where tco.table_name = '${table.getName()}'
          and tco.table_schema = '${table.schemaName || 'public'}'
          and tco.constraint_schema = tco.table_schema
          and tco.constraint_type = 'FOREIGN KEY'
        order by kcu.table_schema, kcu.table_name, kcu.ordinal_position
        `);

        let lastId: string | undefined;
        let foreignKey: ForeignKey | undefined;
        for (const row of rows) {
            if (row.constraint_name !== lastId) {
                lastId = row.constraint_name;
                const foreignTable = database.getTable(row.referenced_table_name);
                foreignKey = table.addForeignKey(row.constraint_name, foreignTable);
            }

            if (foreignKey) {
                foreignKey.addReference(row.column_name, row.referenced_column_name);
                foreignKey.onUpdate = row.update_rule;
                foreignKey.onDelete = row.delete_rule;
            }
        }
    }

    protected async addColumns(table: Table) {
        const rows = await this.connection.execAndReturnAll(`
        SELECT
            column_name, data_type, column_default, is_nullable,
            numeric_precision, numeric_scale, character_maximum_length
        FROM information_schema.columns
        WHERE
            table_schema = '${table.schemaName || 'public'}' AND table_name = '${table.getName()}'
        `);

        for (const row of rows) {
            const column = table.addColumn(row.column_name);
            parseType(column, PostgresSchemaParser.normalizeType(row.data_type));
            const size = row.character_maximum_length || row.numeric_precision;
            const scale = row.numeric_scale;
            if (size && column.type && size !== this.defaultPrecisions[column.type]) {
                column.size = size;
            }

            if (scale) column.scale = scale;

            column.isNotNull = row.is_nullable === 'NO';

            this.mapDefault(row.column_default, column);

            if (row.data_type.includes('SERIAL')) {
                column.isAutoIncrement = true;
            }
        }
    }

    protected mapDefault(dbDefault: any, column: Column) {
        if (dbDefault === null || dbDefault === undefined) return;

        if ('string' === typeof dbDefault && dbDefault.includes('nextval(') && dbDefault.includes('::regclass')) {
            column.isAutoIncrement = true;
            return;
        }

        const colonPos = dbDefault.indexOf('::');
        if (colonPos !== -1) dbDefault = dbDefault.slice(0, colonPos);

        if (column.type) {
            if (isNumeric(dbDefault) && this.numberTypes.includes(column.type)) {
                column.defaultValue = parseFloat(dbDefault);
                return;
            }

            try {
                //don't judge me
                column.defaultValue = eval(dbDefault);
                // Only json/jsonb defaults are JSON documents. For text-family
                // columns the literal IS the value: `'[]'::text` defaults to the
                // STRING "[]", not an empty array — parsing it corrupts the
                // migration diff (defaultValue [] vs "[]" flags the column as
                // changed forever).
                if (column.type === 'json' || column.type === 'jsonb') {
                    column.defaultValue = JSON.parse(column.defaultValue);
                }
            } catch (error: any) {}
        }

        if (dbDefault.includes('(')) {
            column.defaultExpression = dbDefault;
            return;
        }
    }

    protected async parseTables(database: DatabaseModel, limitTableNames?: string[]) {
        const rows = await this.connection.execAndReturnAll(`
            select table_name, table_schema as schema_name
            from information_schema.tables where table_schema not like 'pg_%' and table_schema = current_schema()
            and table_name != 'geometry_columns' and table_name != 'spatial_ref_sys' and table_type != 'VIEW'
            and table_schema = '${database.schemaName || 'public'}'
            -- A PARTITION is storage of its partitioned table, not a table of the model:
            -- there can be thousands, and each would cost a column and an index query.
            and not exists (
                select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where c.relname = table_name and n.nspname = table_schema and c.relispartition
            )
            order by table_name
        `);

        for (const row of rows) {
            if (limitTableNames && !limitTableNames.includes(row.table_name)) continue;

            const table = database.addTable(row.table_name);
            if (row.schema_name !== 'public') {
                table.schemaName = row.schema_name || database.schemaName;
            } else {
                table.schemaName = database.schemaName;
            }
        }
    }
}
