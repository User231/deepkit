import { test } from 'node:test';

import { expect } from '@deepkit/run/expect';

import { transform, transpile } from './utils.js';

/*
 * A type argument written at a call (`cast<T[]>(x)`) is packed into an array. The runtime
 * keeps the resolved type on that array, so the array must be the SAME one on every call:
 * the compiler moves it to a module-level `const __Ω<n>` — whenever the type argument names
 * nothing that is only in scope at the call. Both ways of running the compiler are held:
 * `transform` (a program, with a binder) and `transpile` (one file, no binder).
 */

const receiver = `type ReceiveType<T> = unknown;\nfunction receive<T>(value?: unknown, type?: ReceiveType<T>): unknown { return type; }\n`;

function both(source: string): string[] {
    return [transform({ app: receiver + source }).app, transpile({ app: receiver + source }).app];
}

/** The statements of the function `run`, as emitted. */
function bodyOfRun(code: string): string {
    const start = code.indexOf('function run');
    expect(start).toBeGreaterThan(-1);
    return code.slice(start);
}

test('a type argument that names only module-level types is one constant for every call', () => {
    for (const code of both(`
        interface Warning { code: string }
        export function run(value: unknown) {
            return receive<Warning[]>(value);
        }
    `)) {
        expect(code).toMatch(/const __Ω0 = \[/);
        expect(bodyOfRun(code)).toContain('__Ω0');
        expect(bodyOfRun(code)).not.toContain("'");
    }
});

test('an inline literal type and a union of primitives are hoisted', () => {
    for (const code of both(`
        export function run(value: unknown) {
            receive<{ a: string; b: number[] }>(value);
            return receive<string | number | bigint>(value);
        }
    `)) {
        expect(code).toMatch(/const __Ω0 = \[/);
        expect(code).toMatch(/const __Ω1 = \[/);
        expect(bodyOfRun(code)).toContain('__Ω0');
        expect(bodyOfRun(code)).toContain('__Ω1');
    }
});

test('two type arguments of one call are two constants', () => {
    for (const code of both(`
        function two<A, B>(a?: ReceiveType<A>, b?: ReceiveType<B>): unknown { return [a, b]; }
        export function run() {
            return two<string, number[]>();
        }
    `)) {
        expect(code).toMatch(/const __Ω0 = \[/);
        expect(code).toMatch(/const __Ω1 = \[/);
    }
});

test('a method of a class and a field initializer are hoisted', () => {
    for (const code of both(`
        interface Warning { code: string }
        export class Reader {
            field = receive<Warning>();
            run(value: unknown) { return receive<Warning[]>(value); }
        }
    `)) {
        expect(code).toMatch(/const __Ω0 = \[/);
        expect(code).toMatch(/const __Ω1 = \[/);
    }
});

test('a name the type argument declares itself does not keep it at the call', () => {
    for (const code of both(`
        interface Warning { code: string; message: string }
        export function run(value: unknown) {
            receive<{ [K in keyof Warning]: Warning[K] }>(value);
            receive<Warning extends { code: infer C } ? C : never>(value);
            return receive<<T>(a: T) => T>(value);
        }
    `)) {
        expect(code).toMatch(/const __Ω0 = \[/);
        expect(code).toMatch(/const __Ω1 = \[/);
        expect(code).toMatch(/const __Ω2 = \[/);
    }
});

const STAYS: Record<string, string> = {
    'a type parameter of the enclosing function': `
        export function run<T>(value: unknown) {
            return receive<T[]>(value);
        }`,
    'a type parameter of the enclosing class': `
        export class Box<T> {
            run(value: unknown) { return receive<T>(value); }
        }`,
    'a type alias declared in the function': `
        export function run(value: unknown) {
            type Local = { a: string };
            return receive<Local[]>(value);
        }`,
    'a class declared in the function': `
        export function run(value: unknown) {
            class Local { a = '' }
            return receive<Local>(value);
        }`,
    'typeof a parameter': `
        export function run(value: { a: string }) {
            return receive<typeof value>(value);
        }`,
    'typeof a variable of an outer function': `
        export function outer() {
            const shape = { a: '' };
            return function run(value: unknown) {
                return receive<typeof shape>(value);
            };
        }`,
    'a module-level name shadowed in the function': `
        interface Warning { code: string }
        export function run(value: unknown) {
            interface Warning { other: number }
            return receive<Warning>(value);
        }`,
    'the this type': `
        export class Self {
            run(value: unknown) { return receive<this>(value); }
        }`,
    'a type parameter used inside a nested own declaration': `
        export function run<T>(value: unknown) {
            return receive<{ [K in keyof T]: T[K] }>(value);
        }`,
};

for (const [name, source] of Object.entries(STAYS)) {
    test(`stays at the call: ${name}`, () => {
        for (const code of both(source)) {
            expect(code).not.toMatch(/const __Ω\d+ = /);
        }
    });
}

test('a call at module level runs once and is left as it is', () => {
    for (const code of both(`
        interface Warning { code: string }
        export const once = receive<Warning[]>();
    `)) {
        expect(code).not.toMatch(/const __Ω\d+ = /);
    }
});

test('a module-level variable does not keep the functions under it at the call', () => {
    for (const code of both(`
        interface Warning { code: string }
        export const run = (value: unknown) => receive<Warning[]>(value);
    `)) {
        expect(code).toMatch(/const __Ω0 = \[/);
    }
});

test('a target the compiler cannot resolve gets the constant through the side channel', () => {
    for (const code of both(`
        interface Warning { code: string }
        export function run(reader: { read<T>(value: unknown): T }, value: unknown) {
            return reader.read<Warning[]>(value);
        }
    `)) {
        expect(code).toMatch(/const __Ω0 = \[/);
        expect(bodyOfRun(code)).toMatch(/\.Ω = __Ω0/);
    }
});

test('a call that passes no type emits no constant', () => {
    for (const code of both(`
        function plain<T>(value: unknown): T { return value as T; }
        export function run(value: unknown) {
            return plain<string[]>(value);
        }
    `)) {
        expect(code).not.toMatch(/const __Ω\d+ = /);
    }
});
