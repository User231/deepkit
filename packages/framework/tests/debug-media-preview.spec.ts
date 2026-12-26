import { Jimp } from 'jimp';
import { test } from 'node:test';

import { Filesystem, FilesystemMemoryAdapter } from '@deepkit/filesystem';
import { HttpResponse } from '@deepkit/http';
import { Logger } from '@deepkit/logger';
import { expect } from '@deepkit/run/expect';

import { DebugHttpController, PreviewImageTools } from '../src/debug/debug-http.controller.js';
import { FilesystemRegistry } from '../src/filesystem.js';

/** The part of a response the controller writes to. */
class SentResponse {
    headers: Record<string, unknown> = {};
    body?: Uint8Array;
    statusCode = 200;

    setHeader(name: string, value: unknown) {
        this.headers[name] = value;
    }

    end(data: Uint8Array) {
        this.body = data;
    }

    status(code: number) {
        this.statusCode = code;
        return this;
    }
}

async function previewOf(controller: DebugHttpController, path: string): Promise<SentResponse> {
    const response = new SentResponse();
    await controller.mediaPreview(0, path, response as unknown as HttpResponse);
    return response;
}

async function setup() {
    const filesystem = new Filesystem(new FilesystemMemoryAdapter());
    const picture = await new Jimp({ width: 1600, height: 1200, color: 0xff0000ff }).getBuffer('image/png');
    await filesystem.write('wide.png', picture);
    const registry = { getFilesystems: () => [filesystem] } as unknown as FilesystemRegistry;
    return { registry, picture, logger: new Logger() };
}

test('a picture preview is scaled down when the optional image packages are installed', async () => {
    const { registry, picture, logger } = await setup();

    const response = await previewOf(new DebugHttpController(registry, logger), 'wide.png');

    expect(response.headers['Content-Type']).toBe('image/png');
    const sent = await Jimp.read(Buffer.from(response.body!));
    expect([sent.width, sent.height]).toEqual([800, 600]);
    expect(response.body!.byteLength).not.toBe(picture.byteLength);
});

test('a picture preview is the picture itself when the optional image packages are not installed', async () => {
    const { registry, picture, logger } = await setup();

    class WithoutImagePackages extends DebugHttpController {
        protected override async loadImageTools(): Promise<PreviewImageTools | undefined> {
            return undefined;
        }
    }

    const response = await previewOf(new WithoutImagePackages(registry, logger), 'wide.png');

    expect(response.statusCode).toBe(200);
    expect(response.headers['Content-Type']).toBe('image/png');
    expect(Buffer.from(response.body!).equals(picture)).toBe(true);
});
