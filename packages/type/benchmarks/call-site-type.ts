/*
 * What a type argument written at the call costs per call: `cast<T[]>(x)` inside a function,
 * against the same cast built once with `castFunction<T[]>()`.
 *
 *   node --import @deepkit/run benchmarks/call-site-type.ts
 */
import { cast, castFunction, is, typeOf } from '../index.js';

interface Warning {
    code: string;
    message: string;
}

const hoisted = castFunction<Warning[]>();

function inline(value: unknown): Warning[] {
    return cast<Warning[]>(value);
}

function inlineIs(value: unknown): boolean {
    return is<string | number | bigint>(value);
}

function inlineTypeOf(): unknown {
    return typeOf<{ a: string; b: Warning[] }>();
}

function measure(name: string, run: () => unknown, rounds: number): void {
    for (let i = 0; i < 2_000; i++) run();
    const samples: number[] = [];
    for (let sample = 0; sample < 7; sample++) {
        const start = process.hrtime.bigint();
        for (let i = 0; i < rounds; i++) run();
        samples.push(Number(process.hrtime.bigint() - start) / rounds);
    }
    samples.sort((a, b) => a - b);
    console.log(`${name.padEnd(46)} ${samples[3].toFixed(0).padStart(8)} ns/call (median of 7)`);
}

const value = [{ code: 'a', message: 'b' }];
measure('castFunction<Warning[]>() built once', () => hoisted(value), 200_000);
measure('cast<Warning[]>(x) at the call', () => inline(value), 20_000);
measure('is<string | number | bigint>(x) at the call', () => inlineIs('1'), 20_000);
measure('typeOf<{ a; b: Warning[] }>() at the call', () => inlineTypeOf(), 20_000);
