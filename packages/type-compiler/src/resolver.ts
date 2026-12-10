import micromatch from 'micromatch';
import {
    CompilerHost,
    CompilerOptions,
    ExportDeclaration,
    Expression,
    ImportDeclaration,
    JSDocImportTag,
    ModuleResolutionCache,
    ResolvedModule,
    SourceFile,
    StringLiteral,
} from 'typescript';
import ts from 'typescript';

const {
    createSourceFile,
    createModuleResolutionCache,
    resolveModuleName,
    isStringLiteral,
    JSDocParsingMode,
    ScriptTarget,
} = ts;

export function patternMatch(path: string, patterns: string[], base?: string): boolean {
    const include = patterns.filter(pattern => pattern[0] !== '!');

    const exclude = patterns.filter(pattern => pattern[0] === '!').map(pattern => pattern.substring(1));

    return micromatch.isMatch(path, include, {
        ignore: exclude,
    });
}

/**
 * What module resolution already found, kept across the files of one process.
 *
 * A transformer is built per source file, and each one used to resolve every
 * import a type came through from nothing: the extension probes, the walk up
 * `node_modules`, every `package.json` on the way read and parsed again. On an
 * application of 1,300 files that was a third of the start under ts-node
 * (3.9 s of 12 s), nearly all of it `stat`.
 *
 * The cache is TypeScript's own (`createModuleResolutionCache`), which shares
 * a non-relative name between a directory and its ancestors and holds the
 * parsed `package.json` files. An answer depends on the compiler options
 * (`paths`, `moduleResolution`, `customConditions`, …), and one process may
 * transform files of several projects, so there is one cache per distinct set
 * of options.
 *
 * Two rules keep it honest in a host that lives longer than one build (a watch,
 * a dev server), both applied by `Resolver`:
 *   - a FAILURE is never taken from the cache: the file may have been created
 *     since, so a name that did not resolve is resolved again without it;
 *   - an answer that names a file which can no longer be read drops the cache
 *     and resolves again.
 */
export class ModuleResolutionCaches {
    protected caches = new Map<string, ModuleResolutionCache>();

    /** Counts `clear()`: a Resolver that holds on to a cache asks for it again when this moved. */
    generation = 0;

    /**
     * The cache of these compiler options — undefined when the options cannot
     * be told apart from another set (a value that is not plain data), in which
     * case the caller resolves without a cache.
     */
    of(compilerOptions: CompilerOptions, host: CompilerHost): ModuleResolutionCache | undefined {
        const key = keyOfCompilerOptions(compilerOptions);
        if (key === undefined) return undefined;
        let cache = this.caches.get(key);
        if (!cache) {
            // A copy: the transformer keeps assigning to its own object, and the
            // cache must go on describing the options it was built for.
            cache = createModuleResolutionCache(
                host.getCurrentDirectory(),
                fileName => host.getCanonicalFileName(fileName),
                { ...compilerOptions },
            );
            this.caches.set(key, cache);
        }
        return cache;
    }

    /** Forget everything. Answers whether there was anything to forget. */
    clear(): boolean {
        const had = this.caches.size > 0;
        this.caches.clear();
        this.generation++;
        return had;
    }
}

function keyOfCompilerOptions(compilerOptions: CompilerOptions): string | undefined {
    const parts: string[] = [];
    try {
        for (const name of Object.keys(compilerOptions).sort()) {
            // The parsed tsconfig.json — a syntax tree with parent pointers. `configFilePath` already names it.
            if (name === 'configFile') continue;
            const value = compilerOptions[name];
            if (value === undefined || 'function' === typeof value) continue;
            parts.push(name + '=' + JSON.stringify(value));
        }
    } catch {
        return undefined;
    }
    return parts.join('\n');
}

/**
 * A utility to resolve a module path and its declaration.
 *
 * It automatically reads a SourceFile, binds and caches it.
 */
export class Resolver {
    constructor(
        public compilerOptions: CompilerOptions,
        public host: CompilerHost,
        protected sourceFiles: { [fileName: string]: SourceFile },
        /**
         * Called with every source file a resolution lands on, cached or freshly
         * read — the files a transform's reflection DEPENDS on. A long-lived
         * host (a bundler's dev server) needs the list to watch them and to
         * drop them from `sourceFiles` when they change; without it the cache
         * outlives the files and a type added to a module keeps reflecting as
         * unknown until the process restarts.
         */
        protected onResolve?: (fileName: string) => void,
        /**
         * Shared by every Resolver of the process (see `ModuleResolutionCaches`).
         * Without it each import is resolved from nothing, as before.
         */
        protected moduleResolution?: ModuleResolutionCaches,
    ) {}

    /** The cache of the current compiler options, looked up once per Resolver: the key is a serialisation of the options. */
    protected resolutionCache?: { generation: number; cache: ModuleResolutionCache | undefined };

    /**
     * To be called by whoever assigns to `compilerOptions` (the object is shared
     * by reference): resolution then asks for the cache of the new options.
     */
    compilerOptionsChanged(): void {
        this.resolutionCache = undefined;
    }

    protected getResolutionCache(): ModuleResolutionCache | undefined {
        if (!this.moduleResolution) return undefined;
        if (!this.resolutionCache || this.resolutionCache.generation !== this.moduleResolution.generation) {
            this.resolutionCache = {
                generation: this.moduleResolution.generation,
                cache: this.moduleResolution.of(this.compilerOptions, this.host),
            };
        }
        return this.resolutionCache.cache;
    }

    resolve(
        from: SourceFile,
        importOrExportNode: ExportDeclaration | ImportDeclaration | JSDocImportTag,
    ): SourceFile | undefined {
        const moduleSpecifier: Expression | undefined = importOrExportNode.moduleSpecifier;
        if (!moduleSpecifier) return;
        if (!isStringLiteral(moduleSpecifier)) return;

        return this.resolveSourceFile(from, moduleSpecifier);
    }

    protected resolveImpl(
        modulePath: StringLiteral,
        sourceFile: SourceFile,
        useCache: boolean = true,
    ): ResolvedModule | undefined {
        if (this.host.resolveModuleNameLiterals !== undefined) {
            const results = this.host.resolveModuleNameLiterals(
                [modulePath],
                sourceFile.fileName,
                /*reusedNames*/ undefined,
                this.compilerOptions,
                sourceFile,
                undefined,
            );
            if (results[0]) return results[0].resolvedModule;
            return;
        }
        if (this.host.resolveModuleNames !== undefined) {
            return this.host.resolveModuleNames(
                [modulePath.text],
                sourceFile.fileName,
                /*reusedNames*/ undefined,
                /*redirectedReference*/ undefined,
                this.compilerOptions,
            )[0];
        }
        if (useCache) {
            const cache = this.getResolutionCache();
            if (cache) {
                const cached = resolveModuleName(
                    modulePath.text,
                    sourceFile.fileName,
                    this.compilerOptions,
                    this.host,
                    cache,
                );
                if (cached.resolvedModule) return cached.resolvedModule;
                // Not found — or not found THEN. A failure is not believed from the cache.
            }
        }
        const result = resolveModuleName(modulePath.text, sourceFile.fileName, this.compilerOptions, this.host);
        return result.resolvedModule;
    }

    /**
     * Tries to resolve the .ts/d.ts file path for a given module path.
     * Scans relative paths. Looks into package.json "types" and "exports" (with new 4.7 support)
     *
     * @param sourceFile the SourceFile of the file that contains the import. modulePath is relative to that.
     * @param modulePath the x in 'from x'.
     */
    resolveSourceFile(sourceFile: SourceFile, modulePath: StringLiteral): SourceFile | undefined {
        return this.resolveSourceFileImpl(sourceFile, modulePath, true);
    }

    protected resolveSourceFileImpl(
        sourceFile: SourceFile,
        modulePath: StringLiteral,
        useCache: boolean,
    ): SourceFile | undefined {
        const result = this.resolveImpl(modulePath, sourceFile, useCache);
        if (!result) return;

        // only .ts, .tsx and .d.ts files are supported
        if (
            !result.resolvedFileName.endsWith('.ts') &&
            !result.resolvedFileName.endsWith('.tsx') &&
            !result.resolvedFileName.endsWith('.d.ts')
        ) {
            return;
        }

        const fileName = result.resolvedFileName;
        this.onResolve?.(fileName);
        if (this.sourceFiles[fileName]) return this.sourceFiles[fileName];

        const source = this.host.readFile(result.resolvedFileName);
        if (source === undefined && useCache && this.moduleResolution?.clear()) {
            // The answer may be a remembered one, and the file it names is gone
            // (moved, or replaced by a directory): what was remembered is
            // dropped and the name resolved once more from the disk.
            return this.resolveSourceFileImpl(sourceFile, modulePath, false);
        }
        if (!source) return;
        const moduleSourceFile = (this.sourceFiles[fileName] = createSourceFile(
            fileName,
            source,
            {
                languageVersion: this.compilerOptions.target || ScriptTarget.ES2018,
                // JSDocParsingMode is not available in TS < 5.3
                jsDocParsingMode: JSDocParsingMode ? JSDocParsingMode.ParseNone : undefined,
            },
            true,
        ));

        this.sourceFiles[fileName] = moduleSourceFile;

        //@ts-ignore
        ts.bindSourceFile(moduleSourceFile, this.compilerOptions);

        return moduleSourceFile;
    }
}
