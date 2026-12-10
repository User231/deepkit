/**
 * Module resolution is remembered across the files of one process — a
 * transformer is built per source file, and without the cache every one of
 * them probes the disk again for each import a type came through — and what is
 * remembered never outlives the disk: a failure is not believed, and an answer
 * that names a file which is gone is dropped.
 *
 * @see packages/type-compiler/src/resolver.ts `ModuleResolutionCaches`
 */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { after, before, describe, test } from 'node:test';
import { tmpdir } from 'os';
import { join } from 'path';
import ts from 'typescript';

import { expect } from '@deepkit/run/expect';

import { Cache } from '../src/compiler.js';
import { ModuleResolutionCaches, Resolver } from '../src/resolver.js';

let root: string;
before(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'deepkit-resolver-cache-')));
});
after(() => rmSync(root, { recursive: true, force: true }));

const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
};

/** A fresh directory per test, with `files` written into it. */
function project(name: string, files: Record<string, string>): string {
    const dir = join(root, name);
    for (const [file, content] of Object.entries(files)) {
        mkdirSync(join(dir, file, '..'), { recursive: true });
        writeFileSync(join(dir, file), content);
    }
    return dir;
}

/** A compiler host that counts the questions module resolution asks the disk. */
function countingHost(compilerOptions: ts.CompilerOptions = options) {
    const host = ts.createCompilerHost(compilerOptions);
    const count = { probes: 0 };
    const { fileExists, directoryExists } = host;
    host.fileExists = fileName => {
        count.probes++;
        return fileExists.call(host, fileName);
    };
    host.directoryExists = directoryName => {
        count.probes++;
        return directoryExists!.call(host, directoryName);
    };
    return { host, count };
}

/** What `import … from '<specifier>'` in `fromFile` resolves to — the way a transformer of that file asks. */
function resolveFrom(fromFile: string, specifier: string, host: ts.CompilerHost, caches: ModuleResolutionCaches | undefined, compilerOptions: ts.CompilerOptions = options): string | undefined {
    // A Resolver per importing file, as there is a transformer per file; only `caches` is shared.
    const resolver = new Resolver({ ...compilerOptions }, host, {}, undefined, caches);
    const from = ts.createSourceFile(fromFile, '', ts.ScriptTarget.ES2022, true);
    return resolver.resolveSourceFile(from, ts.factory.createStringLiteral(specifier))?.fileName;
}

describe('Resolver - module resolution cache', () => {
    test('the second file of a directory resolves the same import without asking the disk', () => {
        const dir = project('same-import', {
            'dep.ts': 'export interface Dep { a: string }\n',
            'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', types: './index.d.ts' }),
            'node_modules/pkg/index.d.ts': 'export interface Pkg { a: string }\n',
        });
        const caches = new ModuleResolutionCaches();
        const { host, count } = countingHost();

        expect(resolveFrom(join(dir, 'a.ts'), './dep', host, caches)).toBe(join(dir, 'dep.ts'));
        expect(resolveFrom(join(dir, 'a.ts'), 'pkg', host, caches)).toBe(join(dir, 'node_modules/pkg/index.d.ts'));
        expect(count.probes).toBeGreaterThan(0);

        count.probes = 0;
        expect(resolveFrom(join(dir, 'b.ts'), './dep', host, caches)).toBe(join(dir, 'dep.ts'));
        expect(resolveFrom(join(dir, 'b.ts'), 'pkg', host, caches)).toBe(join(dir, 'node_modules/pkg/index.d.ts'));
        expect(count.probes).toBe(0);
    });

    test('without the shared caches every file asks the disk again', () => {
        const dir = project('no-cache', { 'dep.ts': 'export interface Dep { a: string }\n' });
        const { host, count } = countingHost();

        expect(resolveFrom(join(dir, 'a.ts'), './dep', host, undefined)).toBe(join(dir, 'dep.ts'));
        count.probes = 0;
        expect(resolveFrom(join(dir, 'b.ts'), './dep', host, undefined)).toBe(join(dir, 'dep.ts'));
        expect(count.probes).toBeGreaterThan(0);
    });

    test('a name that did not resolve is found once its file exists', () => {
        const dir = project('late-file', { 'a.ts': '' });
        const caches = new ModuleResolutionCaches();
        const { host } = countingHost();

        expect(resolveFrom(join(dir, 'a.ts'), './later', host, caches)).toBe(undefined);
        writeFileSync(join(dir, 'later.ts'), 'export interface Later { a: string }\n');
        expect(resolveFrom(join(dir, 'b.ts'), './later', host, caches)).toBe(join(dir, 'later.ts'));
    });

    test('an answer whose file is gone is resolved again from the disk', () => {
        const dir = project('moved-file', { 'dep.ts': 'export interface Dep { a: string }\n' });
        const caches = new ModuleResolutionCaches();
        const { host } = countingHost();

        expect(resolveFrom(join(dir, 'a.ts'), './dep', host, caches)).toBe(join(dir, 'dep.ts'));

        // `dep.ts` becomes `dep/index.ts`: the remembered answer names a file that no longer exists.
        mkdirSync(join(dir, 'dep'));
        renameSync(join(dir, 'dep.ts'), join(dir, 'dep/index.ts'));
        expect(resolveFrom(join(dir, 'b.ts'), './dep', host, caches)).toBe(join(dir, 'dep/index.ts'));
        // …and the new answer is the remembered one from here on.
        expect(resolveFrom(join(dir, 'c.ts'), './dep', host, caches)).toBe(join(dir, 'dep/index.ts'));
    });

    test('an answer is remembered per set of compiler options', () => {
        const dir = project('per-options', {
            'one/thing.ts': 'export interface One { a: string }\n',
            'two/thing.ts': 'export interface Two { a: string }\n',
        });
        const caches = new ModuleResolutionCaches();
        const one = { ...options, paths: { '@alias/*': [join(dir, 'one/*')] } };
        const two = { ...options, paths: { '@alias/*': [join(dir, 'two/*')] } };

        expect(resolveFrom(join(dir, 'a.ts'), '@alias/thing', countingHost(one).host, caches, one)).toBe(join(dir, 'one/thing.ts'));
        expect(resolveFrom(join(dir, 'a.ts'), '@alias/thing', countingHost(two).host, caches, two)).toBe(join(dir, 'two/thing.ts'));
        expect(resolveFrom(join(dir, 'b.ts'), '@alias/thing', countingHost(one).host, caches, one)).toBe(join(dir, 'one/thing.ts'));
    });

    test('compiler options that are not plain data resolve without a cache', () => {
        const dir = project('odd-options', { 'dep.ts': 'export interface Dep { a: string }\n' });
        const caches = new ModuleResolutionCaches();
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        const odd = { ...options, plugins: [circular] } as ts.CompilerOptions;
        const { host } = countingHost(odd);

        expect(caches.of(odd, host)).toBe(undefined);
        expect(resolveFrom(join(dir, 'a.ts'), './dep', host, caches, odd)).toBe(join(dir, 'dep.ts'));
    });

    test('a wipe of the parsed files keeps what was resolved', () => {
        const cache = new Cache();
        const resolution = cache.moduleResolution;
        for (let i = 0; i < 301; i++) cache.sourceFiles['file' + i] = ts.createSourceFile('file' + i + '.ts', '', ts.ScriptTarget.ES2022);
        cache.tick();
        expect(Object.keys(cache.sourceFiles).length).toBe(0);
        expect(cache.moduleResolution).toBe(resolution);
    });
});
