/*
 * Deepkit Framework
 * Copyright (C) 2021 Deepkit UG, Marc J. Schmidt
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 *
 * You should have received a copy of the MIT License along with this program.
 */
import sqlstring from 'sqlstring';

import { ClassType, isArray, isObject } from '@deepkit/core';
import { DatabaseEntityRegistry, MigrateOptions } from '@deepkit/orm';
import {
    ReflectionClass,
    ReflectionKind,
    ReflectionProperty,
    Serializer,
    Type,
    binaryTypes,
    databaseAnnotation,
    isCustomTypeClass,
    isDateType,
    isIntegerType,
    partitionOf,
} from '@deepkit/type';

import { SqlError } from '../error.js';
import { PreparedAdapter } from '../prepare.js';
import { SchemaParser, parseType } from '../reverse/schema-parser.js';
import {
    Column,
    ColumnDiff,
    DatabaseDiff,
    DatabaseModel,
    ForeignKey,
    IndexModel,
    Table,
    TableDiff,
} from '../schema/table.js';
import { sqlSerializer } from '../serializer/sql-serializer.js';
import { splitDotPath } from '../sql-adapter.js';
import { Sql } from '../sql-builder.js';
import { SQLFilterBuilder } from '../sql-filter-builder.js';

export function isSet(v: any): boolean {
    return v !== '' && v !== undefined && v !== null;
}

export function isNonUndefined(type: Type): boolean {
    // null|undefined don't change the column type, but only whether they are nullable or not.
    return type.kind !== ReflectionKind.undefined && type.kind !== ReflectionKind.null;
}

export function typeResolvesToString(type: Type): boolean {
    if (type.kind === ReflectionKind.string) return true;
    if (type.kind === ReflectionKind.literal && 'string' === typeof type.literal) return true;
    if (type.kind === ReflectionKind.union)
        return type.types.filter(isNonUndefined).every(v => typeResolvesToString(v));
    if (type.kind === ReflectionKind.enum) return typeResolvesToString(type.indexType);
    return false;
}

export function typeResolvesToNumber(type: Type): boolean {
    if (type.kind === ReflectionKind.number) return true;
    if (type.kind === ReflectionKind.literal && 'number' === typeof type.literal) return true;
    if (type.kind === ReflectionKind.union) return type.types.filter(isNonUndefined).every(typeResolvesToNumber);
    if (type.kind === ReflectionKind.enum) return typeResolvesToNumber(type.indexType);
    return false;
}

export function typeResolvesToBigInt(type: Type): boolean {
    if (type.kind === ReflectionKind.bigint) return true;
    if (type.kind === ReflectionKind.literal && 'bigint' === typeof type.literal) return true;
    if (type.kind === ReflectionKind.union) return type.types.filter(isNonUndefined).every(typeResolvesToBigInt);
    if (type.kind === ReflectionKind.enum) return typeResolvesToBigInt(type.indexType);
    return false;
}

export function typeResolvesToInteger(type: Type): boolean {
    if (isIntegerType(type)) return true;
    if (type.kind === ReflectionKind.literal && 'number' === typeof type.literal && Number.isInteger(type.literal)) {
        return true;
    }
    if (type.kind === ReflectionKind.union) return type.types.filter(isNonUndefined).every(typeResolvesToInteger);
    if (type.kind === ReflectionKind.enum) return typeResolvesToInteger(type.indexType);
    return false;
}

/**
 * `any` and `unknown` are the same column: an opaque JSON document the ORM
 * stores and returns without interpreting. `unknown` is the spelling an
 * application under `no-explicit-any` can write — it says "opaque" without
 * switching the type checker off at every read.
 */
export function isOpaqueJsonType(type: Type): boolean {
    return type.kind === ReflectionKind.any || type.kind === ReflectionKind.unknown;
}

export function typeRequiresJSONCast(type: Type): boolean {
    if (isOpaqueJsonType(type)) return true;
    if (type.kind === ReflectionKind.objectLiteral || isCustomTypeClass(type)) return true;
    if (type.kind === ReflectionKind.array) return true;
    if (typeResolvesToBoolean(type) || typeResolvesToNumber(type) || typeResolvesToString(type)) return false;
    return true;
}

export function typeResolvesToBoolean(type: Type): boolean {
    if (type.kind === ReflectionKind.boolean) return true;
    if (type.kind === ReflectionKind.literal && 'boolean' === typeof type.literal) return true;
    if (type.kind === ReflectionKind.union) return type.types.filter(isNonUndefined).every(typeResolvesToBoolean);
    if (type.kind === ReflectionKind.enum) return typeResolvesToBoolean(type.indexType);
    return false;
}

export function typeResolvesToDate(type: Type): boolean {
    if (type.kind === ReflectionKind.union) return type.types.filter(isNonUndefined).every(isDateType);
    return isDateType(type);
}

export function noopSqlTypeCaster(placeholder: string): string {
    return placeholder;
}

export interface NamingStrategy {
    getColumnName(property: ReflectionProperty, databaseAdapterAnnotationId: string): string;

    getTableName(reflectionClass: ReflectionClass<any>): string;
}

export class DefaultNamingStrategy implements NamingStrategy {
    getColumnName(property: ReflectionProperty, databaseAdapterAnnotationId: string): string {
        const dbOptions = databaseAnnotation.getDatabase(property.type, databaseAdapterAnnotationId) || {};

        return dbOptions?.name || property.getNameAsString();
    }

    getTableName(reflectionClass: ReflectionClass<any>): string {
        return reflectionClass.getCollectionName();
    }
}

export class SqlPlaceholderStrategy {
    constructor(public offset: number = 0) {}

    getPlaceholder(): string {
        return '?';
    }
}

interface NativeTypeInformation {
    needsIndexPrefix: boolean;
    defaultIndexSize: number;
}

export type TypeMappingChecker = (type: Type) => boolean;

export interface TypeMapping {
    sqlType: string;
    size?: number;
    scale?: number;
    unsigned?: boolean;
}

/**
 * Dialect-agnostic description of an upsert, assembled by the query resolver and turned into
 * dialect SQL by {@link DefaultPlatform.getUpsertSQL}. All identifiers are already escaped; the
 * value tuples already carry placeholders + type casts. `updateColumns` empty ⇒ ignore-on-conflict.
 *
 * The rows come in ONE of two shapes. `valueTuples`: a tuple of placeholders per row, a bind
 * parameter per value. `columnArrays`: one cast placeholder per COLUMN, each bound to the array
 * of that column's values (`$1::bigint[]`) — the rows are then read with `unnest`, the statement
 * has as many parameters as columns whatever the row count, and its text never changes. Only a
 * platform that answers {@link DefaultPlatform.getSqlArrayTypeCaster} is ever handed the second.
 */
export interface UpsertSpec {
    tableNameEscaped: string;
    columns: string[];
    valueTuples: string[];
    columnArrays?: string[];
    conflictColumns: string[];
    updateColumns: string[];
    guard: { column: string; op: string }[];
}

export abstract class DefaultPlatform {
    protected defaultSqlType = 'text';
    protected defaultNowExpression: string = ''; //e.g. NOW()

    /**
     * The ID used in annotation to get database related type information (like `type`, `default`, `defaultExpr`, ...) via databaseAnnotation.getDatabase.
     */
    public annotationId = '*';

    protected typeMapping = new Map<ReflectionKind | TypeMappingChecker, TypeMapping>();
    protected nativeTypeInformation = new Map<string, Partial<NativeTypeInformation>>();

    public abstract schemaParserType: ClassType<SchemaParser>;

    public serializer: Serializer = sqlSerializer;
    public namingStrategy: NamingStrategy = new DefaultNamingStrategy();
    public placeholderStrategy: ClassType<SqlPlaceholderStrategy> = SqlPlaceholderStrategy;

    /**
     * How many bind parameters one statement may carry. Postgres and MySQL send the parameter
     * count as an int16 on the wire (65535); SQLite's ceiling is its compile-time
     * SQLITE_MAX_VARIABLE_NUMBER. Multi-row writers (see `SQLQueryResolver.upsert`) split their
     * statements along this so a big row set never becomes a statement the driver mangles.
     */
    public maxBindParams: number = 65535;

    /**
     * Whether a multi-row upsert binds one ARRAY per column instead of one parameter per value,
     * where every column it writes has an array cast ({@link getSqlArrayTypeCaster}). The switch
     * exists to get the per-value statement back on a platform that has the array form.
     */
    public upsertFromArrays: boolean = true;

    /**
     * How many rows one array-bound upsert statement carries. The bind-parameter ceiling does not
     * apply to it (its parameters are the columns), so this bounds the statement's size instead.
     */
    public maxArrayUpsertRows: number = 5000;

    /**
     * About how many bytes of bound values one upsert statement carries, in either form. A row
     * count does not bound a statement whose rows are wide (a column holding a whole document),
     * and what one statement may carry is limited in bytes at every layer: the driver builds a
     * bound array as one string (V8: about 512 MB), Postgres reads one message of at most 1 GB,
     * MySQL one of `max_allowed_packet`. The count is an estimate (`boundBytes` in
     * `sql-adapter.ts`) that the encoding can exceed several times, hence a default far below
     * those limits. A row heavier than the budget is sent alone; lower the number where
     * something in front of the database takes less.
     */
    public maxUpsertStatementBytes: number = 32 * 1024 * 1024;

    applyLimitAndOffset(sql: Sql, limit?: number, offset?: number): void {
        if (limit !== undefined) sql.append('LIMIT ' + this.quoteValue(limit));
        if (offset) sql.append('OFFSET ' + this.quoteValue(offset));
    }

    createSqlFilterBuilder(
        adapter: PreparedAdapter,
        reflectionClass: ReflectionClass<any>,
        tableName: string,
    ): SQLFilterBuilder {
        return new SQLFilterBuilder(
            adapter,
            reflectionClass,
            tableName,
            this.serializer,
            new this.placeholderStrategy(),
        );
    }

    getMigrationTableName() {
        return `deepkit_orm_migration`;
    }

    quoteValue(value: any): string {
        if (!(value instanceof Date) && (isObject(value) || isArray(value)))
            return sqlstring.escape(JSON.stringify(value));
        return sqlstring.escape(value);
    }

    getAggregateSelect(tableName: string, property: ReflectionProperty, func: string) {
        return `${func}(${tableName}.${this.quoteIdentifier(this.namingStrategy.getColumnName(property, this.annotationId))})`;
    }

    addBinaryType(sqlType: string, size?: number, scale?: number) {
        this.addType(
            (type: Type) => {
                return type.kind === ReflectionKind.class && binaryTypes.includes(type.classType);
            },
            sqlType,
            size,
            scale,
        );
    }

    /**
     * Last matching check wins.
     */
    addType(
        kind: ReflectionKind | TypeMappingChecker,
        sqlType: string,
        size?: number,
        scale?: number,
        unsigned?: boolean,
    ) {
        this.typeMapping.set(kind, { sqlType, size, scale, unsigned });
    }

    getColumnListDDL(columns: Column[]) {
        return columns.map(v => this.getIdentifier(v)).join(', ');
    }

    getSchemaDelimiter(): string {
        return '.';
    }

    /**
     * If the platform supports the `SELECT FOR UPDATE` or `SELECT FOR SHARE`.
     */
    supportsSelectFor(): boolean {
        return false;
    }

    /**
     * If the platform supports the `PRIMARY KEY` section in `CREATE TABLE(column, column, PRIMARY KEY())`;
     */
    supportsInlinePrimaryKey(): boolean {
        return true;
    }

    /**
     * If the platform supports the `CONSTRAINT %s FOREIGN KEY` section in `CREATE TABLE(column, column, CONSTRAINT %s FOREIGN KEY)`;
     */
    supportsInlineForeignKey(): boolean {
        return true;
    }

    getPrimaryKeyDDL(table: Table) {
        if (!table.hasPrimaryKey()) return '';

        return `PRIMARY KEY (${this.getColumnListDDL(table.getPrimaryKeyConstraintColumns())})`;
    }

    /**
     * The clause that follows `CREATE TABLE (…)` for a partitioned table
     * (`entity.partitionBy()`). A platform that has partitioned tables overrides it.
     */
    getPartitionDDL(table: Table): string {
        if (!table.partition) return '';
        throw new SqlError(
            'DK-SQL015',
            `Table ${table.getName()} is declared partitioned, which the ${this.constructor.name} does not support.`,
        );
    }

    normalizeTables(tables: Table[]) {}

    getEntityFields(schema: ReflectionClass<any>): ReflectionProperty[] {
        const fields: ReflectionProperty[] = [];
        for (const property of schema.getProperties()) {
            if (property.isBackReference()) continue;
            fields.push(property);
        }
        return fields;
    }

    protected getTypeMapping(type: Type): TypeMapping | undefined {
        let mapping = undefined as TypeMapping | undefined;
        const annotation = databaseAnnotation.getDatabase(type, this.annotationId);
        if (annotation && annotation.type) {
            return { sqlType: annotation.type };
        }

        for (const [checker, m] of this.typeMapping.entries()) {
            if ('number' === typeof checker) {
                if (checker === type.kind) mapping = m;
            } else {
                if (checker(type)) mapping = m;
            }
        }
        return mapping;
    }

    protected setColumnType(column: Column, typeProperty: ReflectionProperty) {
        column.type = this.defaultSqlType;
        const options = typeProperty.getDatabase(this.annotationId);
        if (options && options.type) {
            parseType(column, options.type);
        } else {
            const map = this.getTypeMapping(typeProperty.type);
            if (map) {
                column.type = map.sqlType;
                column.size = map.size;
                column.scale = map.scale;
                column.unsigned = map.unsigned === true;
            }
        }

        if (
            !column.defaultExpression &&
            this.defaultNowExpression &&
            typeProperty.type.kind === ReflectionKind.class &&
            typeProperty.type.classType === Date
        ) {
            const initializer = typeProperty.getDefaultValueFunction();
            if (initializer && initializer.toString().includes('new Date')) {
                //infer as NOW()
                column.defaultValue = undefined;
                column.defaultExpression = this.defaultNowExpression;
            }
        }
    }

    /**
     * Whether an accessor to e.g. "shippingAddress"->'$.street' = ?
     * requires real json at ? or SQL value is enough.
     * If this returns true, the value for ? is passed through JSON.stringify().
     */
    deepColumnAccessorRequiresJsonString(): boolean {
        return true;
    }

    getDeepColumnAccessor(table: string, column: string, path: string) {
        if (!path.startsWith('[')) path = '.' + path;
        return `${table ? table + '.' : ''}${this.quoteIdentifier(column)}->${this.quoteValue('$' + path)}`;
    }

    getColumnAccessor(table: string, path: string) {
        if (path.includes('.')) {
            const [first, second] = splitDotPath(path);
            return this.getDeepColumnAccessor(table, first, second);
        }

        return `${table ? table + '.' : ''}${this.quoteIdentifier(path)}`;
    }

    getModifyDatabaseDDL(databaseDiff: DatabaseDiff, options: MigrateOptions): string[] {
        const lines: string[] = [];

        if (options.isDropSchema()) {
            for (const table of databaseDiff.removedTables) lines.push(this.getDropTableDDL(table));
        }

        for (const [from, to] of databaseDiff.renamedTables) lines.push(this.getRenameTableDDL(from, to));

        for (const table of databaseDiff.addedTables) {
            lines.push(...this.getAddTableDDL(table));
            if (options.isIndex()) {
                lines.push(...this.getAddIndicesDDL(table));
            }
        }

        for (const tableDiff of databaseDiff.modifiedTables) lines.push(...this.getModifyTableDDL(tableDiff, options));

        if (!this.supportsInlineForeignKey() && options.isForeignKey()) {
            for (const table of databaseDiff.addedTables) lines.push(...this.getAddForeignKeysDDL(table));
        }

        if (lines.length) {
            lines.unshift(this.getBeginDDL());
            lines.push(this.getEndDDL());
        }

        return lines.filter(isSet);
    }

    createTables(entityRegistry: DatabaseEntityRegistry, database: DatabaseModel = new DatabaseModel()): Table[] {
        const mergedToSingleTable = new Set<ReflectionClass<any>>();

        const refs = new Map<ReflectionClass<any>, ReflectionClass<any>>();

        for (let schema of entityRegistry.forMigration()) {
            //a parent of a single-table inheritance might already be added
            if (mergedToSingleTable.has(schema)) continue;

            if (!schema.getProperties().length) {
                throw new SqlError(
                    'DK-SQL007',
                    `Entity ${schema.getClassName()} has no properties. Is reflection enabled?`,
                );
            }

            //if the schema is decorated with singleTableInheritance, all properties of all siblings will be copied, as all
            //will be in one big table.
            if (schema.singleTableInheritance) {
                const superClass = schema.getSuperReflectionClass();
                if (!superClass)
                    throw new SqlError(
                        'DK-SQL008',
                        `Class ${schema.getClassName()} has singleTableInheritance enabled but has no super class.`,
                    );

                if (mergedToSingleTable.has(superClass)) continue;
                mergedToSingleTable.add(superClass);

                const discriminant = superClass.getSingleTableInheritanceDiscriminantName();

                schema = superClass.clone();
                refs.set(superClass, schema);

                //add all properties from all sub classes.
                for (const subSchema of schema.subClasses) {
                    for (let property of subSchema.getProperties()) {
                        if (schema.hasProperty(property.getName())) continue;
                        property = property.clone();
                        //make all newly added properties optional
                        property.setOptional(true);
                        schema.registerProperty(property);
                    }
                }
            }

            const table = new Table(this.namingStrategy.getTableName(schema));

            database.schemaMap.set(schema, table);

            table.schemaName = schema.databaseSchemaName || database.schemaName;

            for (const property of this.getEntityFields(schema)) {
                if (property.isBackReference()) continue;
                if (property.isDatabaseMigrationSkipped(database.adapterName)) continue;

                const column = table.addColumn(
                    this.namingStrategy.getColumnName(property, this.annotationId),
                    property,
                );
                const dbOptions = databaseAnnotation.getDatabase(property.type, this.annotationId) || {};

                if (!property.isAutoIncrement()) {
                    if (dbOptions.default !== undefined) {
                        column.defaultValue = dbOptions.default;
                    } else if (dbOptions.defaultExpr) {
                        column.defaultExpression = dbOptions.defaultExpr;
                    } else if (!dbOptions.noDefault && !property.hasDefaultFunctionExpression()) {
                        column.defaultValue = property.getDefaultValue();
                    }
                }

                // `any`/`unknown` admit null, and the serializer stores a JS null
                // in such a column as SQL NULL (same as explicit `| null` unions)
                // — so the column must accept NULL, else every null write violates
                // a NOT NULL constraint the type system never promised.
                const isNullable = property.isNullable() || property.isOptional() || isOpaqueJsonType(property.type);
                column.isNotNull = !isNullable;
                column.isPrimaryKey = property.isPrimaryKey();
                if (property.isAutoIncrement()) {
                    column.isAutoIncrement = true;
                    column.isNotNull = true;
                }

                const typeProperty = property.isReference()
                    ? property.getResolvedReflectionClass().getPrimary()
                    : property;
                this.setColumnType(column, typeProperty);
            }
        }

        //set foreign keys
        for (let [schema, table] of database.schemaMap.entries()) {
            for (const property of schema.getProperties()) {
                const reference = property.getReference();
                if (!reference) continue;

                const foreignSchema = entityRegistry.get(property.type);
                const foreignTable = database.schemaMap.get(refs.get(foreignSchema) || foreignSchema);
                if (!foreignTable) {
                    throw new SqlError(
                        'DK-SQL009',
                        `Referenced entity ${foreignSchema.getClassName()} from ${schema.getClassName()}.${property.getNameAsString()} is not available`,
                    );
                }
                const foreignKey = table.addForeignKey('', foreignTable);
                foreignKey.localColumns = [
                    table.getColumn(this.namingStrategy.getColumnName(property, this.annotationId)),
                ];
                foreignKey.foreignColumns = foreignTable.getPrimaryKeys();
                if (reference.onDelete) foreignKey.onDelete = reference.onDelete;
                if (reference.onUpdate) foreignKey.onUpdate = reference.onUpdate;
            }
        }

        //create index
        for (let [schema, table] of database.schemaMap.entries()) {
            for (const index of schema.indexes) {
                if (index.options.name && table.hasIndexByName(index.options.name)) continue;

                //index.names are property names; columns are registered under their
                //(possibly remapped, e.g. DatabaseField<{name}>) column names.
                const columns = index.names.map(v =>
                    table.getColumn(
                        schema.hasProperty(v)
                            ? this.namingStrategy.getColumnName(schema.getProperty(v), this.annotationId)
                            : v,
                    ),
                );
                if (table.hasIndex(columns, index.options.unique)) continue;

                const addedIndex = table.addIndex(index.options.name || '', index.options.unique);
                addedIndex.columns = columns;
                addedIndex.spatial = index.options.spatial || false;
                addedIndex.where = index.options.where || '';
                addedIndex.partial = addedIndex.where !== '';
            }

            //sqlite and postgres do not create a index for foreign keys. But this
            //is rather important for back referencing joins.
            for (const foreignKeys of table.foreignKeys) {
                if (table.hasIndex(foreignKeys.localColumns)) continue;

                //there's no need to add an index to a foreign key that is a primary key
                const allPrimaryKey = foreignKeys.localColumns.every(v => v.isPrimaryKey);
                if (allPrimaryKey) continue;

                const index = table.addIndex(foreignKeys.getName(), false);
                index.columns = foreignKeys.localColumns;
            }

            //manual composite indices
            for (const property of schema.getProperties()) {
                const indexOptions = property.getIndex();
                if (!indexOptions) continue;

                const column = table.getColumnForProperty(property);
                if (table.hasIndex([column], indexOptions.unique)) continue;

                const addedIndex = table.addIndex('', indexOptions.unique);
                addedIndex.columns = [column];
            }

            const partition = partitionOf(schema);
            if (partition) {
                table.partition = {
                    strategy: partition.strategy,
                    columns: partition.names.map(v =>
                        table.getColumn(this.namingStrategy.getColumnName(schema.getProperty(v), this.annotationId)),
                    ),
                };
                // A database enforces a unique index inside one partition only, and refuses
                // one that does not name the partition key. Say so here, by its entity.
                for (const index of table.getUnices()) {
                    const missing = table.partition.columns.filter(v => !index.columns.includes(v));
                    if (!missing.length) continue;
                    throw new SqlError(
                        'DK-SQL016',
                        `Unique index (${index.columns.map(v => v.name).join(', ')}) of the partitioned table ${table.getName()} ` +
                            `must include its partition key (${missing.map(v => v.name).join(', ')}).`,
                    );
                }
            }
        }

        const tables = [...database.schemaMap.values()];
        this.normalizeTables(tables);
        database.tables = tables;
        return tables;
    }

    quoteIdentifier(id: string): string {
        return `"${id.replace('.', '"."')}"`;
    }

    isJson(type: Type): boolean {
        return this.getTypeMapping(type)?.sqlType.includes('json') || false;
    }

    getSqlTypeCaster(type: Type): (placeholder: string) => string {
        return noopSqlTypeCaster;
    }

    /**
     * The cast of a placeholder bound to an ARRAY of values of `type` — a whole column of a bulk
     * write as one parameter. Undefined (the default) where the dialect has no such form, and
     * for every type whose value the driver does not write inside an array exactly as it writes
     * it alone: the writer then keeps one parameter per value.
     */
    getSqlArrayTypeCaster(type: Type): ((placeholder: string) => string) | undefined {
        return undefined;
    }

    getTableIdentifier(schema: ReflectionClass<any>): string {
        const collectionName = this.namingStrategy.getTableName(schema);

        if (schema.databaseSchemaName)
            return this.quoteIdentifier(schema.databaseSchemaName + this.getSchemaDelimiter() + collectionName);
        return this.quoteIdentifier(collectionName);
    }

    /**
     * Build the dialect's upsert statement. Not all SQL dialects share a syntax (Postgres/SQLite
     * use `ON CONFLICT`, MySQL uses `ON DUPLICATE KEY UPDATE`), so the default throws and each
     * supporting platform overrides — a platform that hasn't implemented it fails loudly rather
     * than emitting invalid SQL.
     */
    getUpsertSQL(spec: UpsertSpec): string {
        throw new SqlError(
            'DK-SQL014',
            `Upsert (insertOrIgnore/insertOrUpdate) is not implemented for ${this.constructor.name}.`,
        );
    }

    /**
     * Shared `INSERT ... ON CONFLICT` builder for the dialects that support it (Postgres, SQLite).
     * Both reference the existing row by the table name (no INSERT alias — SQLite doesn't allow
     * one) and the proposed row via `EXCLUDED`, so a guarded upsert is
     * `... DO UPDATE SET c = EXCLUDED.c WHERE EXCLUDED.g <op> table.g`.
     */
    protected buildOnConflictUpsert(spec: UpsertSpec): string {
        const { tableNameEscaped, columns, valueTuples, columnArrays, conflictColumns, updateColumns, guard } = spec;

        let action: string;
        if (updateColumns.length === 0) {
            action = 'DO NOTHING';
        } else {
            const set = updateColumns.map(c => `${c} = EXCLUDED.${c}`).join(', ');
            let where = '';
            if (guard.length) {
                where =
                    ' WHERE ' +
                    guard.map(g => `EXCLUDED.${g.column} ${g.op} ${tableNameEscaped}.${g.column}`).join(' AND ');
            }
            action = `DO UPDATE SET ${set}${where}`;
        }

        // `unnest` of several arrays is a row per position: the columns in the order they are named.
        const source = columnArrays
            ? `SELECT * FROM unnest(${columnArrays.join(', ')})`
            : `VALUES ${valueTuples.join(', ')}`;

        return (
            `INSERT INTO ${tableNameEscaped} (${columns.join(', ')}) ` +
            `${source} ` +
            `ON CONFLICT (${conflictColumns.join(', ')}) ${action}`
        );
    }

    getIdentifier(object: Table | Column | IndexModel | ForeignKey, append: string = ''): string {
        if (object instanceof Table) return this.getFullIdentifier(object, append);
        return this.quoteIdentifier(object.getName() + append);
    }

    getFullIdentifier(object: Table | Column, append: string = ''): string {
        return this.quoteIdentifier(object.getFullName(this.getSchemaDelimiter()) + append);
    }

    getPrimaryKeyName(table: Table): string {
        return this.getFullIdentifier(table, '_pk');
    }

    getDropPrimaryKeyDDL(table: Table) {
        if (!table.hasPrimaryKey()) return '';

        return `ALTER TABLE ${this.getIdentifier(table)} DROP CONSTRAINT ${this.getPrimaryKeyName(table)}`;
    }

    getAddPrimaryKeyDDL(table: Table) {
        return `ALTER TABLE ${this.getIdentifier(table)} ADD ${this.getPrimaryKeyDDL(table)}`;
    }

    getBeginDDL(): string {
        return '';
    }

    getEndDDL(): string {
        return '';
    }

    getAddTablesDDL(database: DatabaseModel): string[] {
        const ddl: string[] = [];

        ddl.push(this.getBeginDDL());

        for (const table of database.tables) {
            ddl.push(this.getDropTableDDL(table));
            ddl.push(...this.getAddTableDDL(table));
            ddl.push(...this.getAddIndicesDDL(table));
        }

        for (const table of database.tables) {
            if (!this.supportsInlineForeignKey()) ddl.push(...this.getAddForeignKeysDDL(table));
        }

        ddl.push(this.getEndDDL());

        return ddl.filter(isSet);
    }

    getAddSchemasDDL(database: DatabaseModel): string {
        const schemaNames = new Set<string>();

        if (database.schemaName) schemaNames.add(database.schemaName);
        for (const table of database.tables) {
            if (table.schemaName) schemaNames.add(table.schemaName);
        }

        return [...schemaNames.values()].map(v => this.getAddSchemaDDL(v)).join(';\n');
    }

    getAddSchemaDDL(schemaName: string): string {
        if (!schemaName) return '';
        return `CREATE SCHEMA ${this.quoteIdentifier(schemaName)}`;
    }

    getUseSchemaDDL(table: Table) {
        return ``;
    }

    getResetSchemaDDL(table: Table): string {
        return ``;
    }

    getRenameTableDDL(from: Table, to: Table): string {
        return `ALTER TABLE ${this.getIdentifier(from)} RENAME TO ${this.getIdentifier(to)}`;
    }

    supportsAggregatedAlterTable(): boolean {
        return true;
    }

    getModifyTableDDL(diff: TableDiff, options: MigrateOptions): string[] {
        // Whether and how a table is partitioned is fixed at its creation. The only DDL
        // that reaches the declared table makes it again, EMPTY: the rows are the
        // reader's to carry over or to rebuild.
        if (diff.partitionChanged) {
            const recreate = [this.getDropTableDDL(diff.from), ...this.getAddTableDDL(diff.to)];
            if (options.isIndex()) recreate.push(...this.getAddIndicesDDL(diff.to));
            return recreate.filter(isSet);
        }

        const ddl: string[] = [];

        // drop indices, foreign keys
        if (options.isForeignKey()) {
            for (const foreignKey of diff.removedFKs.values()) ddl.push(this.getDropForeignKeyDDL(foreignKey));
            for (const [from] of diff.modifiedFKs.values()) ddl.push(this.getDropForeignKeyDDL(from));
        }

        if (options.isDropIndex()) {
            for (const index of diff.removedIndices.values()) ddl.push(this.getDropIndexDDL(index));
        }

        if (options.isIndex()) {
            for (const [from] of diff.modifiedIndices.values()) ddl.push(this.getDropIndexDDL(from));
            for (const [from, to] of diff.renamedIndices.values()) ddl.push(...this.getRenameIndexDDL(from, to));
        }

        //merge field changes into one command. This is more compatible especially with PK constraints.
        const alterTableLines: string[] = [];

        const prefix = `ALTER TABLE ${this.getIdentifier(diff.to)}`;

        const add = (value: string) => {
            if (this.supportsAggregatedAlterTable() && value.trim().startsWith(prefix)) {
                alterTableLines.push(value.trim().substr(prefix.length));
            } else {
                ddl.push(value);
            }
        };

        // alter entity structure
        if (diff.hasModifiedPk()) add(this.getDropPrimaryKeyDDL(diff.from));
        for (const [from, to] of diff.renamedColumns.values()) add(this.getRenameColumnDDL(from, to));
        if (diff.modifiedColumns.length)
            for (const columnDiff of diff.modifiedColumns) add(this.getModifyColumnDDL(columnDiff));
        if (diff.addedColumns.length) for (const column of diff.addedColumns) add(this.getAddColumnDDL(column));
        for (const column of diff.removedColumns.values()) add(this.getRemoveColumnDDL(column));

        if (diff.hasModifiedPk()) add(this.getAddPrimaryKeyDDL(diff.to));

        if (alterTableLines.length) {
            ddl.push(`${prefix} ${alterTableLines.map(v => v.trim()).join(', ')}`);
        }

        // create indices, foreign keys
        if (options.isIndex()) {
            for (const [, to] of diff.modifiedIndices.values()) ddl.push(this.getAddIndexDDL(to));
            for (const index of diff.addedIndices.values()) ddl.push(this.getAddIndexDDL(index));
        }

        if (options.isForeignKey()) {
            for (const [, to] of diff.modifiedFKs.values()) ddl.push(this.getAddForeignKeyDDL(to));
            for (const foreignKey of diff.addedFKs.values()) ddl.push(this.getAddForeignKeyDDL(foreignKey));
        }

        return ddl.filter(isSet);
    }

    getAddTableDDL(table: Table, withForeignKey: boolean = true): string[] {
        const lines: string[] = [];

        lines.push(this.getUseSchemaDDL(table));

        lines.push(this.getCreateTableDDL(table, withForeignKey));

        lines.push(this.getResetSchemaDDL(table));

        return lines.filter(isSet);
    }

    getCreateTableDDL(table: Table, withForeignKey: boolean = true): string {
        const lines: string[] = [];
        for (const column of table.columns) lines.push(this.getColumnDDL(column));
        if (this.supportsInlinePrimaryKey() && table.hasPrimaryKey()) lines.push(this.getPrimaryKeyDDL(table));
        if (withForeignKey) {
            if (this.supportsInlineForeignKey())
                for (const foreignKey of table.foreignKeys) lines.push(this.getForeignKeyDDL(foreignKey));
        }

        return `CREATE TABLE ${this.getIdentifier(table)} (\n    ${lines.join(',\n    ')}\n)${this.getPartitionDDL(table)}`;
    }

    getAddForeignKeysDDL(table: Table): string[] {
        return table.foreignKeys.map(v => this.getAddForeignKeyDDL(v)).filter(isSet);
    }

    getAddIndicesDDL(table: Table): string[] {
        return table.indices.map(v => this.getAddIndexDDL(v));
    }

    getAddForeignKeyDDL(foreignKey: ForeignKey): string {
        return `ALTER TABLE ${this.getIdentifier(foreignKey.table)} ADD ${this.getForeignKeyDDL(foreignKey)}`;
    }

    getForeignKeyDDL(foreignKey: ForeignKey): string {
        const ddl: string[] = [];

        ddl.push(
            `
        CONSTRAINT ${this.getIdentifier(foreignKey)}
        FOREIGN KEY (${this.getColumnListDDL(foreignKey.localColumns)})
        REFERENCES ${this.getIdentifier(foreignKey.foreign)} (${this.getColumnListDDL(foreignKey.foreignColumns)})
        `.trim(),
        );

        if (foreignKey.onUpdate) ddl.push(`ON UPDATE ${foreignKey.onUpdate}`);
        if (foreignKey.onDelete) ddl.push(`ON DELETE ${foreignKey.onDelete}`);

        return ddl.join(' ');
    }

    getAddIndexDDL(index: IndexModel): string {
        const u = index.isUnique ? ' UNIQUE' : '';

        const columns: string[] = [];
        for (const column of index.columns) {
            if (index.size) {
                columns.push(`${this.getIdentifier(column)}(${index.size})`);
                continue;
            }

            const typeInfo = this.nativeTypeInformation.get(column.type || '');
            if (typeInfo && typeInfo.needsIndexPrefix) {
                columns.push(`${this.getIdentifier(column)}(${typeInfo.defaultIndexSize || 100})`);
                continue;
            }

            columns.push(`${this.getIdentifier(column)}`);
        }

        const where = index.where ? ` WHERE ${index.where}` : '';
        return `CREATE${u} INDEX ${this.getIdentifier(index)} ON ${this.getIdentifier(index.table)} (${columns.join(', ')})${where}`;
    }

    getDropTableDDL(table: Table): string {
        return `DROP TABLE IF EXISTS ${this.getIdentifier(table)}`;
    }

    // getAddColumnDDL(column: Column): string {
    //     return `ALTER TABLE ${this.getIdentifier(column.table)} ADD ${this.getColumnDDL(column)}`;
    // }

    getRemoveColumnDDL(column: Column): string {
        return `ALTER TABLE ${this.getIdentifier(column.table)} DROP COLUMN ${this.getIdentifier(column)}`;
    }

    getRenameColumnDDL(from: Column, to: Column): string {
        return `ALTER TABLE ${this.getIdentifier(from.table)} RENAME COLUMN ${this.getIdentifier(from)} TO ${this.getIdentifier(to)}`;
    }

    // getModifyColumnDDL(column: Column): string {
    //     return `ALTER TABLE ${this.getIdentifier(column.table)} MODIFY ${this.getColumnDDL(column)}`;
    // }

    getModifyColumnDDL(diff: ColumnDiff): string {
        return `ALTER TABLE ${this.getIdentifier(diff.to.table)} MODIFY ${this.getColumnDDL(diff.to)}`;
    }

    getAddColumnDDL(column: Column) {
        return `ALTER TABLE ${this.getIdentifier(column.table)} ADD ${this.getColumnDDL(column)}`;
    }

    getDropForeignKeyDDL(foreignKey: ForeignKey): string {
        return `ALTER TABLE ${this.getIdentifier(foreignKey.table)} DROP CONSTRAINT ${this.getIdentifier(foreignKey)}`;
    }

    getDropIndexDDL(index: IndexModel): string {
        return `DROP INDEX ${this.getIdentifier(index)}`;
    }

    /**
     * Give an existing index the name the model declares. The portable fallback is a
     * drop + create (the index is rebuilt); platforms with an in-place rename override it.
     */
    getRenameIndexDDL(from: IndexModel, to: IndexModel): string[] {
        return [this.getDropIndexDDL(from), this.getAddIndexDDL(to)];
    }

    getUniqueDDL(unique: IndexModel): string {
        return `UNIQUE INDEX ${this.getIdentifier(unique)} (${this.getColumnListDDL(unique.columns)})`;
    }

    getColumnDDL(column: Column) {
        const ddl: string[] = [];

        ddl.push(this.getIdentifier(column));
        ddl.push((column.type || 'INTEGER') + column.getSizeDefinition());
        ddl.push(this.getColumnDefaultValueDDL(column));
        ddl.push(column.isNotNull ? this.getNotNullString() : this.getNullString());
        if (column.isAutoIncrement) ddl.push(this.getAutoIncrement());

        return ddl.filter(isSet).join(' ');
    }

    getColumnDefaultValueDDL(column: Column) {
        if (column.defaultExpression !== undefined || column.defaultValue !== undefined) {
            return 'DEFAULT ' + this.getDefaultExpression(column);
        }
        return '';
    }

    getDefaultExpression(column: Column): string {
        if (column.defaultExpression !== undefined) {
            return column.defaultExpression;
        }
        if (column.defaultValue !== undefined) {
            return this.quoteValue(column.defaultValue);
        }
        return '';
    }

    getAutoIncrement() {
        return 'IDENTITY';
    }

    getNotNullString() {
        return 'NOT NULL';
    }

    getNullString() {
        return 'NULL';
    }
}
