import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Logger } from '@deepkit/logger';
import { RpcKernel } from '@deepkit/rpc';
import { RpcTcpServer } from '@deepkit/rpc-tcp';
import { expect } from '@deepkit/run/expect';
import { FrameCategory, encodeCompoundKey } from '@deepkit/stopwatch';

import { DebugBrokerBus } from '../src/debug/broker.js';
import { FileStopwatchStore } from '../src/debug/stopwatch/store.js';

/**
 * An application that neither starts its broker nor profiles writes nothing to
 * its working directory. A container that runs as a user who does not own that
 * directory could not boot otherwise: the broker server is constructed in every
 * application, and the debug store is closed in every one.
 */

/** A channel that takes what is published and keeps none of it. */
const noBus = { channel: () => ({ publish: async () => undefined }) } as unknown as DebugBrokerBus;

test('a server on a unix socket makes the socket folder when it starts, not when it is constructed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dk-rest-'));
    try {
        const folder = join(root, 'var');
        const server = new RpcTcpServer(new RpcKernel(), join(folder, 'broker.sock'));
        expect(existsSync(folder)).toBe(false);

        await server.start();
        expect(existsSync(join(folder, 'broker.sock'))).toBe(true);
        server.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('a debug store that recorded nothing leaves no folder at close; one that recorded writes it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dk-rest-'));
    try {
        const config = { varPath: join(root, 'var/'), debugStorePath: 'debug/' };

        const idle = new FileStopwatchStore(config, noBus, new Logger());
        await idle.close();
        expect(existsSync(join(root, 'var'))).toBe(false);

        const used = new FileStopwatchStore(config, noBus, new Logger());
        used.data({ cid: encodeCompoundKey(1, 0), category: FrameCategory.http, data: { method: 'GET', clientIp: '127.0.0.1' } });
        await used.close();
        expect(existsSync(join(root, 'var/debug/frames-data.bin'))).toBe(true);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
