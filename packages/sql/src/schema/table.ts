/*
 * Deepkit Framework
 * Copyright (C) 2021 Deepkit UG, Marc J. Schmidt
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 *
 * You should have received a copy of the MIT License along with this program.
 */
import { arrayRemoveItem } from '@deepkit/core';
import { ReflectionClass, ReflectionProperty, genericEqual } from '@deepkit/type';

import { SqlError } from '../error.js';
import { cyrb53 } from '../hash.js';

export class DatabaseModel {
    public schemaName: string = '';

    public schemaMap = new Map<ReflectionClass<any>, Table>();

    constructor(
        public tables: Table[] = [],
        public adapterName: string = '',
    ) {}

    getTableForClass(schema: ReflectionClass<any>): Table {
        const table = this.schemaMap.get(schema);
        if (!table) throw new SqlError('DK-SQL004', `No table for entity ${schema.getClassName()}`);
        return table;
    }

    removeUnknownTables(other: DatabaseModel) {
        for (const table of this.tables.slice()) {
            if (!other.hasTable(table.name, table.schemaName)) {
                arrayRemoveItem(this.tables, table);
            }
        }
    }

    removeTable(name: string, schemaName?: string) {
        if (!this.hasTable(name, schemaName)) return;
        const table = this.getTable(name, schemaName);
        arrayRemoveItem(this.tables, table);
    }

    addTable(name: string) {
        const table = new Table(name);
        this.tables.push(table);
        return table;
    }

    getTable(name: string, schemaName?: string): Table {
        const table = this.tables.find(v => v.isName(name, schemaName));
        if (!table) throw new SqlError('DK-SQL005', `Could not find table ${name} in schema ${schemaName}`);
        return table;
    }

    getTableNames(): string[] {
        return this.tables.map(v => v.getName());
    }

    getTableForFull(fullName: string, schemaDelimiter: string): Table {
        let name = fullName.includes(schemaDelimiter) ? fullName.split(schemaDelimiter)[0] : fullName;
        let schemaName = fullName.includes(schemaDelimiter) ? fullName.split(schemaDelimiter)[1] : '';
        return this.getTable(name, schemaName);
    }

    hasTable(name: string, schemaName?: string): boolean {
        return this.tables.some(v => v.isName(name, schemaName));
    }
}

/** How a table is partitioned: the strategy and the columns of the partition key, in order. */
export interface TablePartition {
    strategy: 'list' | 'hash' | 'range';
    columns: Column[];
}

/** `list (org_id)` — one spelling for a comparison and for a message. */
export function describePartition(partition: TablePartition | undefined): string {
    if (!partition) return 'not partitioned';
    return `${partition.strategy} (${partition.columns.map(v => v.name).join(', ')})`;
}

export class Table {
    public schemaName: string = '';
    public alias: string = '';

    /**
     * Set when the table is PARTITIONED (`entity.partitionBy()`): it stores nothing
     * itself, its partitions do. The partitions are not part of the model.
     */
    public partition?: TablePartition;

    /**
     * The name the database gave the PRIMARY KEY constraint, on a table parsed from
     * a live database — what a `DROP CONSTRAINT` has to say. Unset on a table built
     * from an entity: the platform then names the constraint as it would create it.
     */
    public primaryKeyName?: string;

    public columnForProperty: Map<ReflectionProperty, Column> = new Map();
    public columns: Column[] = [];
    public indices: IndexModel[] = [];
    public foreignKeys: ForeignKey[] = [];

    constructor(public name: string) {}

    isName(name: string, schemaName?: string): boolean {
        if (schemaName && schemaName !== this.schemaName) return false;
        return this.name === name;
    }

    getName(): string {
        return this.name;
    }

    getFullName(schemaDelimiter: string): string {
        return (this.schemaName ? this.schemaName + schemaDelimiter : '') + this.name;
    }

    addColumn(name: string, property?: ReflectionProperty): Column {
        const column = new Column(this, name);
        this.columns.push(column);
        if (property) this.columnForProperty.set(property, column);
        return column;
    }

    addIndex(name: string, unique = false): IndexModel {
        const index = new IndexModel(this, name, unique);
        this.indices.push(index);
        return index;
    }

    addForeignKey(name: string, foreignTable: Table): ForeignKey {
        const foreignKey = new ForeignKey(this, name, foreignTable);
        this.foreignKeys.push(foreignKey);
        return foreignKey;
    }

    hasColumn(name: string): boolean {
        return this.columns.some(v => v.name === name);
    }

    getColumn(name: string): Column {
        const column = this.columns.find(v => v.name === name);
        if (!column) throw new Error(`Column ${name} not found at table ${this.name}`);
        return column;
    }

    getColumnForProperty(property: ReflectionProperty): Column {
        const column = this.columnForProperty.get(property);
        if (!column) throw new Error(`Column ${property.getNameAsString()} not found at table ${this.name}`);
        return column;
    }

    getPrimaryKeys(): Column[] {
        return this.columns.filter(v => v.isPrimaryKey);
    }

    /**
     * The columns of the database's PRIMARY KEY constraint. For a partitioned table
     * that is the partition key followed by the primary key: a database enforces a
     * key inside one partition only, so the partition key has to be part of it.
     */
    getPrimaryKeyConstraintColumns(): Column[] {
        const primaryKeys = this.getPrimaryKeys();
        if (!this.partition) return primaryKeys;
        return [...this.partition.columns, ...primaryKeys.filter(v => !this.partition!.columns.includes(v))];
    }

    getAutoIncrements(): Column[] {
        return this.columns.filter(v => v.isAutoIncrement);
    }

    getIndices() {
        return this.indices.filter(v => !v.isUnique);
    }

    getIndex(name: string) {
        return this.indices.find(v => v.getName() === name);
    }

    getUnices() {
        return this.indices.filter(v => v.isUnique);
    }

    hasPrimaryKey() {
        return this.getPrimaryKeys().length > 0;
    }

    hasCompositePrimaryKey() {
        return this.getPrimaryKeys().length > 1;
    }

    getForeignKeyOfLocalColumn(column: Column): ForeignKey | undefined {
        for (const foreignKey of this.foreignKeys) {
            if (foreignKey.localColumns.includes(column)) return foreignKey;
        }
        return;
    }

    hasIndexByName(name: string): boolean {
        for (const index of this.indices) {
            if (name && index.name === name) return true;
        }
        return false;
    }

    hasIndex(columns: Column[], unique = false): boolean {
        //the order in index is important, so we don't mess with that.
        const indexName = columns.map(v => v.name).join(',');
        for (const index of this.indices) {
            if (index.isUnique !== unique) continue;
            const thisIndexName = index.columns.map(v => v.name).join(',');
            if (thisIndexName === indexName) return true;
        }
        return false;
    }
}

export class Column {
    public description: string = '';

    public type?: string;
    public size?: number;
    public scale?: number;
    public unsigned: boolean = false;

    public defaultValue?: any;

    //e.g. 'NOW()'
    public defaultExpression?: string;

    public isNotNull = false;
    public isPrimaryKey = false;
    public isAutoIncrement = false;

    constructor(
        public table: Table,
        public name: string, //real column name (probably transformed to snake case, or something)
    ) {}

    getName(): string {
        return this.name;
    }

    getFullName(): string {
        return this.table.getName() + '.' + this.getName();
    }

    getSizeDefinition() {
        if (undefined === this.size) return '';
        if (undefined !== this.scale) return `(${this.size}, ${this.scale})`;
        return `(${this.size})`;
    }
}

export class IndexModel {
    public columns: Column[] = [];

    public spatial: boolean = false;
    public partial: boolean = false;

    /**
     * The predicate of a partial index as the entity declares it (`IndexOptions.where`),
     * `''` for a plain index. Only a DECLARED index carries it: a database rewrites the
     * predicate it stores, so the text parsed back could never be compared. The diff
     * compares `partial` instead, and the predicate is part of the generated NAME — a
     * changed predicate is a different index (drop + create), never a silent no-op.
     */
    public where: string = '';

    /**
     * The index keys on an expression rather than on plain columns (Postgres `indexprs`).
     * Such a key has no column the model can name, so the parsed `columns` list only
     * holds its plain members — never enough to decide the index equals another.
     */
    public hasExpressions: boolean = false;

    /**
     * The access method when it is not the platform's default (`gin`, `gist`, … — Postgres
     * `pg_am.amname`), `''` for the default. A GIN index over a column is not the btree
     * index an entity declares on it, even though both list the same column.
     */
    public method: string = '';

    public size: number = 0;

    /**
     * A unique index that BACKS a table constraint (`UNIQUE (...)` in CREATE TABLE, or
     * `ALTER TABLE ... ADD CONSTRAINT`), as opposed to one created with `CREATE UNIQUE INDEX`.
     * Postgres drops the two differently — a constraint-backed index only through its
     * constraint, a plain one only through `DROP INDEX` — so the schema parser records which
     * it found, and the platform picks the statement that will actually run. Meaningful only
     * on an index parsed from a live database; one built from an entity is not yet either.
     */
    public isConstraint: boolean = false;

    constructor(
        public table: Table,
        public name: string,
        public isUnique = false,
    ) {}

    getName(): string {
        if (!this.name) {
            const hash: string[] = [];
            for (const column of this.columns) hash.push(column.name + '/' + column.size);
            if (this.where) hash.push('where/' + this.where);
            const prefix = this.isUnique ? 'u' : 'i';
            return this.table.getName() + '_' + prefix + cyrb53(hash.join('|'));
        }

        return this.name;
    }

    hasColumn(columnName: string) {
        return this.columns.some(v => v.getName() === columnName);
    }

    addColumn(columnName: string) {
        this.columns.push(this.table.getColumn(columnName));
    }

    valueOf(): string {
        return `${this.isUnique ? 'UNIQUE INDEX' : 'INDEX'} ${this.getName()} COLUMNS(${this.columns.map(v => v.getName())})`;
    }
}

export type ForeignKeyAction = 'RESTRICT' | 'NO ACTION' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT';

export class ForeignKey {
    public localColumns: Column[] = [];
    public foreignColumns: Column[] = [];

    public onUpdate: ForeignKeyAction = 'CASCADE';
    public onDelete: ForeignKeyAction = 'CASCADE';

    constructor(
        public table: Table,
        public name: string,
        public foreign: Table,
    ) {}

    getName(): string {
        if (!this.name) {
            const hash: string[] = [];
            for (const column of this.localColumns) hash.push(column.name + '/' + column.size);
            for (const column of this.foreignColumns) hash.push(column.name + '/' + column.size);
            return this.table.getName() + '_fk' + cyrb53(hash.join('|'));
        }

        return this.name;
    }

    addReference(localColumnName: string, foreignColumnName: string) {
        this.localColumns.push(this.table.getColumn(localColumnName));
        this.foreignColumns.push(this.foreign.getColumn(foreignColumnName));
    }

    getColumnMapping(): [from: Column, to: Column][] {
        const res: [from: Column, to: Column][] = [];
        for (let i = 0; i < this.localColumns.length; i++) {
            res.push([this.localColumns[i], this.foreignColumns[i]]);
        }
        return res;
    }

    valueOf() {
        return `fk=${this.getName()} to ${this.foreign.getName()} (${this.getColumnMapping().map(([from, to]) => `${from.getName()}=>${to.getName()}`)})`;
    }
}

export class ColumnPropertyDiff {
    constructor(
        public readonly from: any,
        public readonly to: any,
    ) {}
}

export class ColumnDiff {
    constructor(
        public from: Column,
        public to: Column,
        public changedProperties = new Map<keyof Column, ColumnPropertyDiff>(),
    ) {}

    valueOf() {
        const res: string[] = [];
        for (const [key, value] of this.changedProperties.entries()) {
            res.push(`${key}: ${JSON.stringify(value.from)}=>${JSON.stringify(value.to)}`);
        }
        return res.join(',');
    }
}

export class ColumnComparator {
    static computeDiff(from: Column, to: Column) {
        const diff = ColumnComparator.compareColumns(from, to);
        return diff.size ? new ColumnDiff(from, to, diff) : undefined;
    }

    static compareColumns(from: Column, to: Column) {
        const changedProperties = new Map<keyof Column, ColumnPropertyDiff>();

        // The TYPE, compared case-insensitively (a parser reads `bigint`, a platform
        // may write `BIGINT`) and only where both sides know it — an auto-increment
        // column's type is the platform's (`SERIAL`), judged by `isAutoIncrement`
        // below. Without this a column changed from bigint to text in the entity was
        // invisible to the diff, while every platform already renders the change
        // (`ALTER … TYPE`) once a ColumnDiff carries it.
        if (
            from.type !== undefined &&
            to.type !== undefined &&
            !from.isAutoIncrement &&
            !to.isAutoIncrement &&
            from.type.toLowerCase() !== to.type.toLowerCase()
        )
            changedProperties.set('type', new ColumnPropertyDiff(from.type, to.type));
        if (from.scale !== to.scale) changedProperties.set('scale', new ColumnPropertyDiff(from.scale, to.scale));
        if (from.size !== to.size) changedProperties.set('size', new ColumnPropertyDiff(from.size, to.size));
        if (from.unsigned !== to.unsigned)
            changedProperties.set('unsigned', new ColumnPropertyDiff(from.unsigned, to.unsigned));
        if (from.isNotNull !== to.isNotNull)
            changedProperties.set('isNotNull', new ColumnPropertyDiff(from.isNotNull, to.isNotNull));
        if (from.isAutoIncrement !== to.isAutoIncrement)
            changedProperties.set('isAutoIncrement', new ColumnPropertyDiff(from.isAutoIncrement, to.isAutoIncrement));
        // "no default" (introspection: undefined) and "DEFAULT NULL" (nullable
        // entity: null) are the same schema in SQL — a nullable column without an
        // explicit default defaults to NULL. Comparing them verbatim flags every
        // nullable column as changed on each migration diff.
        if (!genericEqual(from.defaultValue ?? null, to.defaultValue ?? null))
            changedProperties.set('defaultValue', new ColumnPropertyDiff(from.defaultValue, to.defaultValue));
        if (from.defaultExpression !== to.defaultExpression)
            changedProperties.set(
                'defaultExpression',
                new ColumnPropertyDiff(from.defaultExpression, to.defaultExpression),
            );

        return changedProperties;
    }
}

export class IndexComparator {
    static computeDiff(from: IndexModel, to: IndexModel) {
        //check if order has changed.
        const fromColumnNames = from.columns
            .map(v => v.name)
            .join(',')
            .toLowerCase();
        const toColumnNames = to.columns
            .map(v => v.name)
            .join(',')
            .toLowerCase();
        if (fromColumnNames !== toColumnNames) return true;
        // A partial index is not the plain index over the same columns (it constrains,
        // and serves, a subset of the rows).
        if (from.partial !== to.partial) return true;

        return from.isUnique !== to.isUnique;
    }

    /**
     * Whether two indexes that differ ONLY by name are the same index — the pair a
     * diff reports as a rename instead of a drop plus a create. Deliberately narrow:
     * both must be plain (no partial predicate, no expression key, the default access
     * method, same spatial flag) with the same columns in the same order and the same
     * uniqueness. Anything the model cannot fully see stays a drop + create, so a
     * rename never smuggles a different index in under the declared name.
     */
    static isRename(from: IndexModel, to: IndexModel): boolean {
        if (!from.columns.length || !to.columns.length) return false;
        if (from.partial || to.partial) return false;
        if (from.hasExpressions || to.hasExpressions) return false;
        if (from.method !== to.method) return false;
        if (from.spatial !== to.spatial) return false;
        return !IndexComparator.computeDiff(from, to);
    }
}

export class ForeignKeyComparator {
    static computeDiff(from: ForeignKey, to: ForeignKey) {
        if (from.foreign.getName() !== to.foreign.getName()) return true;

        const fromFkLocalFields = from.localColumns
            .map(v => v.name)
            .join(',')
            .toLowerCase();
        const toFkLocalFields = to.localColumns
            .map(v => v.name)
            .join(',')
            .toLowerCase();
        if (fromFkLocalFields !== toFkLocalFields) return true;

        const fromFkForeignFields = from.localColumns
            .map(v => v.name)
            .join(',')
            .toLowerCase();
        const toFkForeignFields = to.localColumns
            .map(v => v.name)
            .join(',')
            .toLowerCase();
        if (fromFkForeignFields !== toFkForeignFields) return true;

        if (from.onUpdate.toLowerCase() !== to.onUpdate.toLowerCase()) return true;
        if (from.onDelete.toLowerCase() !== to.onDelete.toLowerCase()) return true;

        return false;
    }
}

export class TableDiff {
    public addedColumns: Column[] = [];
    public removedColumns: Column[] = [];
    public modifiedColumns: ColumnDiff[] = [];
    public renamedColumns: [from: Column, to: Column][] = [];

    /** The partitioning differs. No database alters it in place: the table is made again. */
    public partitionChanged: boolean = false;

    public addedPKColumns: Column[] = [];
    public removedPKColumns: Column[] = [];
    public renamedPKColumns: [from: Column, to: Column][] = [];

    public addedIndices: IndexModel[] = [];
    public removedIndices: IndexModel[] = [];
    public modifiedIndices: [from: IndexModel, to: IndexModel][] = [];
    public renamedIndices: [from: IndexModel, to: IndexModel][] = [];

    public addedFKs: ForeignKey[] = [];
    public modifiedFKs: [from: ForeignKey, to: ForeignKey][] = [];
    public removedFKs: ForeignKey[] = [];

    constructor(
        public from: Table,
        public to: Table,
    ) {}

    hasModifiedPk(): boolean {
        return this.addedPKColumns.length > 0 || this.renamedPKColumns.length > 0 || this.removedPKColumns.length > 0;
    }

    toString() {
        let lines: string[] = [];
        lines.push(`  ${this.from.getName()}:`);

        if (this.partitionChanged) {
            lines.push(
                `   partition: ${describePartition(this.from.partition)} => ${describePartition(this.to.partition)}`,
            );
        }

        if (this.addedColumns.length) {
            lines.push('   addedColumns:');
            for (const field of this.addedColumns) lines.push(`     ${field.getName()}:`);
        }

        if (this.removedColumns.length) {
            lines.push('   removedColumns:');
            for (const field of this.removedColumns) lines.push(`     ${field.getName()}:`);
        }

        if (this.renamedColumns.length) {
            lines.push('   renamedColumns:');
            for (const [from, to] of this.renamedColumns) lines.push(`     ${from.getName()} -> ${to.getName()}`);
        }

        if (this.modifiedColumns.length) {
            lines.push('   modifiedColumns:');
            for (const diff of this.modifiedColumns)
                lines.push(`     ${diff.from.getName()}=>${diff.to.getName()} ${diff.valueOf()}`);
        }

        if (this.addedPKColumns.length) {
            lines.push('   addedPKColumns:');
            for (const field of this.addedPKColumns) lines.push(`     ${field.getName()}:`);
        }

        if (this.removedPKColumns.length) {
            lines.push('   removedPKColumns:');
            for (const field of this.removedPKColumns) lines.push(`     ${field.getName()}:`);
        }

        if (this.renamedPKColumns.length) {
            lines.push('   renamedPKColumns:');
            for (const [from, to] of this.renamedPKColumns) lines.push(`     ${from.getName()} -> ${to.getName()}`);
        }

        if (this.addedFKs.length) {
            lines.push('   addedFKs:');
            for (const fk of this.addedFKs) lines.push(`     ${fk.valueOf()}`);
        }

        if (this.modifiedFKs.length) {
            lines.push('   modifiedFKs:');
            for (const [from, to] of this.modifiedFKs) {
                lines.push(`     ${from.getName()} => ${to.getName()}`);
                lines.push(`        ${from.getName()}: ${from.valueOf()}`);
                lines.push(`        ${to.getName()}: ${to.valueOf()}`);
            }
        }

        if (this.removedFKs.length) {
            lines.push('   removedFKs:');
            for (const fk of this.removedFKs) lines.push(`     ${fk.getName()}`);
        }

        if (this.addedIndices.length) {
            lines.push('   addedIndices:');
            for (const index of this.addedIndices) lines.push(`     ${index.valueOf()}`);
        }

        if (this.removedIndices.length) {
            lines.push('   removedIndices:');
            for (const index of this.removedIndices) lines.push(`     ${index.valueOf()}`);
        }

        if (this.renamedIndices.length) {
            lines.push('   renamedIndices:');
            for (const [from, to] of this.renamedIndices) lines.push(`     ${from.getName()} -> ${to.getName()}`);
        }

        if (this.modifiedIndices.length) {
            lines.push('   modifiedIndices:');
            for (const [from, to] of this.modifiedIndices) {
                lines.push(`     ${from.getName()} => ${to.getName()}`);
                lines.push(`        ${from.getName()}: ${from.valueOf()}`);
                lines.push(`        ${to.getName()}: ${to.valueOf()}`);
            }
        }

        return lines.join('\n');
    }
}

export class TableComparator {
    public readonly diff: TableDiff;

    constructor(
        public from: Table,
        public to: Table,
    ) {
        this.diff = new TableDiff(from, to);
    }

    static computeDiff(from: Table, to: Table): TableDiff | undefined {
        const tc = new this(from, to);

        let differences = 0;
        differences += tc.comparePartition();
        differences += tc.compareColumns();
        differences += tc.comparePrimaryKeys();
        differences += tc.compareIndices();
        differences += tc.compareFKs();

        return differences ? tc.diff : undefined;
    }

    /**
     * A table is partitioned or not, and by which key, from its creation: no database
     * alters that in place. A difference is therefore the whole table's.
     */
    protected comparePartition() {
        if (describePartition(this.from.partition) === describePartition(this.to.partition)) return 0;
        this.diff.partitionChanged = true;
        return 1;
    }

    protected compareColumns() {
        const fromColumns = this.from.columns;
        const toColumns = this.to.columns;
        let differences = 0;

        // check for new columns in $toEntity
        for (const column of toColumns) {
            if (!this.from.hasColumn(column.name)) {
                this.diff.addedColumns.push(column);
                differences++;
            }
        }

        // check for removed columns in $toEntity
        for (const column of fromColumns) {
            if (!this.to.hasColumn(column.name)) {
                this.diff.removedColumns.push(column);
                differences++;
            }
        }

        // check for column differences
        for (const fromColumn of fromColumns) {
            if (this.to.hasColumn(fromColumn.name)) {
                const toColumn = this.to.getColumn(fromColumn.name);
                const diff = ColumnComparator.computeDiff(fromColumn, toColumn);
                if (!diff) continue;
                this.diff.modifiedColumns.push(diff);
                differences++;
            }
        }

        // check for column renamings
        for (const addedColumn of this.diff.addedColumns.values()) {
            for (const removedColumn of this.diff.removedColumns.values()) {
                if (!ColumnComparator.computeDiff(addedColumn, removedColumn)) {
                    // no difference except the name, that's probably a renaming
                    this.diff.renamedColumns.push([removedColumn, addedColumn]);
                    arrayRemoveItem(this.diff.addedColumns, addedColumn);
                    arrayRemoveItem(this.diff.removedColumns, removedColumn);
                    differences--;

                    // skip to the next added column
                    break;
                }
            }
        }

        return differences;
    }

    /**
     * The columns of the two PRIMARY KEY constraints, by name — for a partitioned
     * table the partition key counts, on both sides (`getPrimaryKeyConstraintColumns`).
     * Their ORDER inside the constraint is not compared: a model built from an entity
     * has no order of its own to state, only its columns'.
     *
     * Until 2026-12-12 this compared `from` with `from` and asked whether the COLUMN
     * existed, so no primary-key change was ever seen.
     */
    protected comparePrimaryKeys() {
        const fromColumns = this.from.getPrimaryKeyConstraintColumns();
        const toColumns = this.to.getPrimaryKeyConstraintColumns();
        const inFrom = new Set(fromColumns.map(v => v.name));
        const inTo = new Set(toColumns.map(v => v.name));
        let differences = 0;

        // key columns the target has and the source does not
        for (const column of toColumns) {
            if (!inFrom.has(column.name)) {
                this.diff.addedPKColumns.push(column);
                differences++;
            }
        }

        // key columns the source has and the target does not
        for (const column of fromColumns) {
            if (!inTo.has(column.name)) {
                this.diff.removedPKColumns.push(column);
                differences++;
            }
        }

        // check for column renamings
        for (const addedColumn of this.diff.addedPKColumns.values()) {
            for (const removedColumn of this.diff.removedPKColumns.values()) {
                if (!ColumnComparator.computeDiff(addedColumn, removedColumn)) {
                    // no difference except the name, that's probably a renaming
                    this.diff.renamedPKColumns.push([removedColumn, addedColumn]);
                    arrayRemoveItem(this.diff.addedPKColumns, addedColumn);
                    arrayRemoveItem(this.diff.removedPKColumns, removedColumn);
                    differences--;

                    // skip to the next added column
                    break;
                }
            }
        }

        return differences;
    }

    protected compareIndices() {
        let differences = 0;
        const fromIndices = this.from.indices.slice();
        const toIndices = this.to.indices.slice();

        for (const fromIndex of fromIndices.slice()) {
            for (const toIndex of toIndices.slice()) {
                if (fromIndex.getName() === toIndex.getName()) {
                    if (IndexComparator.computeDiff(fromIndex, toIndex)) {
                        //same name, but different columns
                        this.diff.modifiedIndices.push([fromIndex, toIndex]);
                        differences++;
                    }

                    arrayRemoveItem(fromIndices, fromIndex);
                    arrayRemoveItem(toIndices, toIndex);
                }
            }
        }

        // The same index under another name (a hand-written migration's own naming, a
        // generator-naming change) is a RENAME — not a create that duplicates it while
        // the old one lingers (without `drop`) or a drop + rebuild (with it).
        for (const fromIndex of fromIndices.slice()) {
            for (const toIndex of toIndices) {
                if (!IndexComparator.isRename(fromIndex, toIndex)) continue;
                this.diff.renamedIndices.push([fromIndex, toIndex]);
                differences++;
                arrayRemoveItem(fromIndices, fromIndex);
                arrayRemoveItem(toIndices, toIndex);
                break;
            }
        }

        for (const fromIndex of fromIndices) {
            this.diff.removedIndices.push(fromIndex);
            differences++;
        }

        for (const toIndex of toIndices) {
            this.diff.addedIndices.push(toIndex);
            differences++;
        }

        return differences;
    }

    protected compareFKs() {
        let differences = 0;
        const fromForeignKeys = this.from.foreignKeys.slice();
        const toForeignKys = this.to.foreignKeys.slice();

        for (const fromFK of fromForeignKeys.slice()) {
            for (const toFK of toForeignKys.slice()) {
                if (fromFK.getName() === toFK.getName()) {
                    if (ForeignKeyComparator.computeDiff(fromFK, toFK)) {
                        //same name, but different columns
                        this.diff.modifiedFKs.push([fromFK, toFK]);
                        differences++;
                    }

                    arrayRemoveItem(fromForeignKeys, fromFK);
                    arrayRemoveItem(toForeignKys, toFK);
                }
            }
        }

        for (const fromFK of fromForeignKeys) {
            this.diff.removedFKs.push(fromFK);
            differences++;
        }

        for (const toFK of toForeignKys) {
            this.diff.addedFKs.push(toFK);
            differences++;
        }

        return differences;
    }
}

export class DatabaseDiff {
    public addedTables: Table[] = [];
    public removedTables: Table[] = [];
    public modifiedTables: TableDiff[] = [];
    public renamedTables: [from: Table, to: Table][] = [];

    constructor(
        public from: DatabaseModel,
        public to: DatabaseModel,
    ) {}

    removeTable(name: string, schema?: string) {
        this.removedTables = this.removedTables.filter(v => v.name !== name && v.schemaName !== schema);
        this.modifiedTables = this.modifiedTables.filter(v => v.to.name !== name && v.to.schemaName !== schema);
        this.renamedTables = this.renamedTables.filter(([from, to]) => to.name !== name && to.schemaName !== schema);
        this.addedTables = this.addedTables.filter(v => v.name !== name && v.schemaName !== schema);
    }

    forTable(table: Table) {
        this.addedTables = this.addedTables.filter(v => v.name === table.name);
        this.removedTables = this.removedTables.filter(v => v.name === table.name);
        this.modifiedTables = this.modifiedTables.filter(v => v.to.name === table.name);
        this.renamedTables = this.renamedTables.filter(([from, to]) => to.name === table.name);
    }

    getDiff(table: Table): TableDiff | undefined {
        return this.modifiedTables.find(v => v.to.name === table.name);
    }
}

export class DatabaseComparator {
    public readonly diff: DatabaseDiff;

    public withRemoveTable: boolean = true;
    public withRenaming: boolean = true;

    constructor(
        public from: DatabaseModel,
        public to: DatabaseModel,
    ) {
        this.diff = new DatabaseDiff(from, to);
    }

    static computeDiff(from: DatabaseModel, to: DatabaseModel) {
        const dc = new this(from, to);
        let differences = 0;
        differences = dc.compareTables();

        return differences ? dc.diff : undefined;
    }

    protected compareTables() {
        let differences = 0;

        for (const table of this.to.tables) {
            if (!this.from.hasTable(table.getName())) {
                this.diff.addedTables.push(table);
                differences++;
            }
        }

        if (this.withRemoveTable) {
            for (const table of this.from.tables) {
                if (!this.to.hasTable(table.getName())) {
                    this.diff.removedTables.push(table);
                    differences++;
                }
            }
        }

        for (const table of this.from.tables) {
            if (this.to.hasTable(table.getName())) {
                const to = this.to.getTable(table.getName());
                const diff = TableComparator.computeDiff(table, to);
                if (!diff) continue;
                this.diff.modifiedTables.push(diff);
                differences++;
            }
        }

        //check for renamings
        if (this.withRenaming) {
            for (const addedTable of this.diff.addedTables.slice()) {
                for (const removedTable of this.diff.removedTables.slice()) {
                    if (!TableComparator.computeDiff(addedTable, removedTable)) {
                        //no difference except the name, that's probably a renaming
                        arrayRemoveItem(this.diff.addedTables, addedTable);
                        arrayRemoveItem(this.diff.removedTables, removedTable);
                        this.diff.renamedTables.push([removedTable, addedTable]);
                        break;
                    }
                }
            }
        }

        return differences;
    }
}
