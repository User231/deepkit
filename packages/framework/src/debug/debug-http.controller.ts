import mime from 'mime-types';

import { formatError } from '@deepkit/core';
import { Filesystem } from '@deepkit/filesystem';
import { HttpQuery, HttpResponse, http } from '@deepkit/http';
import { Logger } from '@deepkit/logger';

import { FilesystemRegistry } from '../filesystem.js';

function send(response: HttpResponse, data: Uint8Array, name: string, mimeType?: string, lastModified?: Date) {
    response.setHeader('Cache-Control', 'max-age=31536000');
    response.setHeader('Expires', new Date(Date.now() + 31536000 * 1000).toUTCString());
    if (lastModified) {
        response.setHeader('Last-Modified', lastModified.toUTCString());
        response.setHeader('ETag', lastModified.getTime().toString());
    }
    response.setHeader('Content-Disposition', 'inline; filename="' + name + '"');
    mimeType = mimeType || '';
    if (mimeType) response.setHeader('Content-Type', mimeType);
    response.setHeader('Content-Length', data.byteLength);
    response.end(data);
}

function isModuleNotFound(error: unknown): boolean {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
}

/** What the preview asks of the image packages: nothing of their own types leaves this file. */
export interface PreviewImageTools {
    size(data: Buffer): { width?: number; height?: number } | null;
    scaleToFit(data: Buffer, edge: number, mimeType: string): Promise<Buffer>;
}

/**
 * The image packages of the preview, loaded on its first use.
 *
 * `jimp` and `probe-image-size` are OPTIONAL peers of this package: this controller is their only
 * user and it is registered only with `debug: true`. An application that never turns the debugger
 * on installs and loads neither (about 60 packages with their own dependencies); one that does,
 * and has not installed them, gets its previews unscaled and one warning.
 */
async function importImageTools(): Promise<PreviewImageTools> {
    const { Jimp } = await import('jimp');
    //@ts-ignore
    const probe = await import('probe-image-size');
    const sizeOf = probe.default ?? probe;
    return {
        size: data => sizeOf.sync(data),
        async scaleToFit(data, edge, mimeType) {
            const image = await Jimp.read(data);
            return await image.scaleToFit({ w: edge, h: edge }).getBuffer(mimeType as any);
        },
    };
}

let imageTools: Promise<PreviewImageTools | undefined> | undefined;

export class DebugHttpController {
    constructor(
        protected filesystemRegistry: FilesystemRegistry,
        protected logger: Logger,
    ) {}

    /** Undefined when the optional image packages are not installed: said once, in the log. */
    protected loadImageTools(): Promise<PreviewImageTools | undefined> {
        return (imageTools ||= importImageTools().catch(error => {
            if (!isModuleNotFound(error)) throw error;
            this.logger.warn(
                `Image previews are sent unscaled: 'jimp' and 'probe-image-size' are not installed (${formatError(error)})`,
            );
            return undefined;
        }));
    }

    protected getFilesystem(id: number): Filesystem {
        const fs = this.filesystemRegistry.getFilesystems()[id];
        if (!fs) throw new Error(`No filesystem with id ${id} found`);
        return fs;
    }

    @http.GET('api/media/:fs')
    async media(fs: number, path: HttpQuery<string>, response: HttpResponse) {
        const filesystem = this.getFilesystem(fs);
        const file = await filesystem.get(path);
        const mimeType = mime.lookup(path) || '';
        //todo stream
        const data = await filesystem.read(path);
        send(response, data, file.name, mimeType, file.lastModified);
    }

    @http.GET('api/media/:fs/preview')
    async mediaPreview(fs: number, path: HttpQuery<string>, response: HttpResponse) {
        const filesystem = this.getFilesystem(fs);
        const file = await filesystem.get(path);
        const mimeType = mime.lookup(path) || '';

        if (mimeType.startsWith('image/')) {
            const data = await filesystem.read(path);
            if (mimeType === 'image/svg+xml') {
                send(response, data, file.name, mimeType, file.lastModified);
                return;
            }

            const tools = await this.loadImageTools();
            const size = tools?.size(Buffer.from(data));
            if (tools && size && (size.width || 0 > 400 || size.height || 0 > 400)) {
                try {
                    const buffer = await tools.scaleToFit(Buffer.from(data), 800, mimeType);
                    send(response, buffer, file.name, mimeType, file.lastModified);
                    return;
                } catch (error: any) {
                    this.logger.log(`Error resizing image ${path}: ${formatError(error)}`);
                    return response.status(404);
                }
            }

            send(response, data, file.name, mimeType, file.lastModified);
            return;
        }

        return response.status(404);
    }
}
