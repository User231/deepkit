import { test } from 'node:test';

import { expect } from '@deepkit/run/expect';

import { http } from '../src/decorator.js';
import { HttpPayloadTooLargeError } from '../src/http.js';
import { HttpBody, HttpRequest, readBody } from '../src/model.js';
import { HttpConfig } from '../src/module.config.js';
import { createHttpKernel } from './utils.js';

// `HttpConfig.maxBodySize`: a request body is read into memory up to that many
// bytes and no further. Without it `readBody()` held whatever a client sent —
// one request of any size, in one Buffer.

function configured(maxBodySize?: number): HttpConfig {
    const config = new HttpConfig();
    config.maxBodySize = maxBodySize;
    return config;
}

class EchoController {
    reads = 0;

    @http.POST('/echo')
    async echo(request: HttpRequest): Promise<{ length: number }> {
        const text = await request.readBodyText();
        this.reads++;
        return { length: text.length };
    }
}

test('a body within the limit is read as before', async () => {
    const kernel = createHttpKernel([EchoController], [], [], [], [], configured(16));
    const response = await kernel.request(HttpRequest.POST('/echo').body('0123456789abcdef'));
    expect(response.statusCode).toBe(200);
    expect(response.json).toEqual({ length: 16 });
});

test('a body the Content-Length declares over the limit is refused with 413, unread', async () => {
    const kernel = createHttpKernel([EchoController], [], [], [], [], configured(16));
    const response = await kernel.request(HttpRequest.POST('/echo').body('0123456789abcdefg'));
    expect(response.statusCode).toBe(413);
});

test('a body that declares no length is refused at the byte that crosses the limit', async () => {
    const request = HttpRequest.POST('/echo').body('x'.repeat(1000)).build();
    delete request.headers['content-length'];
    await expect(readBody(request, 100)).rejects.toBeInstanceOf(HttpPayloadTooLargeError);
    // Nothing of it was kept for a later reader.
    expect(request.body).toBe(undefined);
});

test('a body that understates its length is still refused', async () => {
    const request = HttpRequest.POST('/echo').body('x'.repeat(1000)).build();
    request.headers['content-length'] = '10';
    await expect(readBody(request, 100)).rejects.toBeInstanceOf(HttpPayloadTooLargeError);
});

test('no limit configured reads a body of any size, as before', async () => {
    const kernel = createHttpKernel([EchoController], [], [], [], [], configured());
    const response = await kernel.request(HttpRequest.POST('/echo').body('x'.repeat(200_000)));
    expect(response.statusCode).toBe(200);
    expect(response.json).toEqual({ length: 200_000 });
});

test('readBody without a limit is unchanged', async () => {
    const request = HttpRequest.POST('/echo').body('hello').build();
    expect((await readBody(request)).toString()).toBe('hello');
});

class UploadController {
    static kept: number | undefined;

    @http.POST('/upload')
    async upload(request: HttpRequest, body: HttpBody<{ note: string }>): Promise<{ note: string }> {
        UploadController.kept = request.body?.byteLength;
        return { note: body.note };
    }
}

test('a parsed body past the limit is not also kept in memory', async () => {
    // The parser reads the stream itself (a form, an upload); the copy it leaves
    // in `request.body` for a later reader is bounded like every other read.
    const kernel = createHttpKernel([UploadController], [], [], [], [], configured(64));
    UploadController.kept = undefined;
    const small = await kernel.request(HttpRequest.POST('/upload').json({ note: 'short' }));
    expect(small.json).toEqual({ note: 'short' });
    expect(UploadController.kept).toBe(JSON.stringify({ note: 'short' }).length);

    UploadController.kept = undefined;
    const long = 'x'.repeat(500);
    const large = await kernel.request(HttpRequest.POST('/upload').json({ note: long }));
    expect(large.json).toEqual({ note: long });
    expect(UploadController.kept).toBe(undefined);
});
