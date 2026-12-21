/*
 * Deepkit Framework
 * Copyright (C) 2021 Deepkit UG, Marc J. Schmidt
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 *
 * You should have received a copy of the MIT License along with this program.
 */
// @ts-ignore
import compression from 'compression';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import http, { Server } from 'http';
import https from 'https';
// @ts-ignore
import { join } from 'path';
import selfsigned from 'selfsigned';
import { SecureContextOptions, TlsOptions } from 'tls';
import type { Server as WebSocketServer, ServerOptions as WebSocketServerOptions } from 'ws';
import ws from 'ws';
import { constants } from 'zlib';

import { sleep } from '@deepkit/core';
import { HttpConfig, HttpKernel, HttpRequest, HttpResponse } from '@deepkit/http';
import { InjectorContext } from '@deepkit/injector';
import { LoggerInterface } from '@deepkit/logger';
import {
    RpcKernel,
    RpcKernelBaseConnection,
    RpcKernelConnection,
    SessionState,
    TransportConnection,
} from '@deepkit/rpc';

import { RpcControllers } from './rpc.js';

export interface WebServerOptions {
    host: string;

    /**
     * Defines the port of the http server.
     * If ssl is defined, this port is used for the https server. If you want to have http and https
     * at the same time, use `httpsPort` accordingly.
     */
    port: number;

    varPath: string;

    compression: number;

    /**
     * If httpsPort and ssl is defined, then the https server is started additional to the http-server.
     *
     * In a production deployment, you usually want both, http and https server.
     * Set `port: 80` and `httpsPort: 443` to have both.
     */
    httpsPort?: number;

    http: HttpConfig;

    /**
     * When external server should be used. If this is set, all other options are ignored.
     */
    server?: Server;

    /**
     * When server is shutting down gracefully, this timeout is used to wait for all connections to be closed.
     */
    gracefulShutdownTimeout: number;

    /**
     * Enables HTTPS.
     * Make sure to pass `sslKey` and `sslCertificate` as well (or use sslOptions).
     */
    ssl: boolean;

    sslKey?: string;
    sslCertificate?: string;
    sslCa?: string;
    sslCrl?: string;

    /**
     * If defined https.createServer is used and all options passed as is to it.
     * Make sure to pass `key` and `cert`, as described in Node's https.createServer() documentation.
     * See https://nodejs.org/api/https.html#https_https_createserver_options_requestlistener
     */
    sslOptions?: SecureContextOptions & TlsOptions;

    /**
     * When true keys & certificates are created on-the-fly (for development purposes).
     * Should not be used in production.
     */
    selfSigned?: boolean;
}

export interface RpcServerListener {
    close(): void | Promise<void>;
}

export interface RpcServerCreateConnection {
    (transport: TransportConnection, request?: HttpRequest): RpcKernelBaseConnection;
}

export interface RpcServerOptions {
    server?: http.Server | https.Server;
}

export interface RpcServerInterface {
    start(options: RpcServerOptions, createRpcConnection: RpcServerCreateConnection): void;
}

export class RpcServer implements RpcServerInterface {
    /**
     * Creates the underlying WebSocket server. Extracted as a protected seam so it can be
     * overridden in tests (inject a fake `RpcServer` subclass) without module-mocking `ws` —
     * node:test's `mock.module()` does not intercept bare node_modules specifiers under the
     * `@deepkit/run` loader.
     */
    protected createWebSocketServer(options: WebSocketServerOptions): WebSocketServer {
        const { Server }: { Server: { new (options: WebSocketServerOptions): WebSocketServer } } = ws;
        return new Server(options);
    }

    start(options: RpcServerOptions, createRpcConnection: RpcServerCreateConnection): RpcServerListener {
        const server = this.createWebSocketServer(options);

        server.on('connection', (ws, req: HttpRequest) => {
            const connection = createRpcConnection(
                {
                    writeBinary(message) {
                        ws.send(message);
                    },
                    close() {
                        ws.close();
                    },
                    bufferedAmount(): number {
                        return ws.bufferedAmount;
                    },
                    clientAddress(): string {
                        return req.getRemoteAddress();
                    },
                },
                req,
            );

            ws.on('message', (message: Uint8Array | string, isBinary?: boolean) => {
                // The RPC wire protocol is binary-only. A text frame is never an RPC message —
                // it is a foreign protocol that reached this port, since the RPC WebSocket server
                // answers every upgrade path. `ws@7` hands text over as a string, `ws@8` as a
                // Buffer with isBinary=false; both index into character codes rather than bytes,
                // so the BSON reader would read a nonsense document size out of them.
                if ('string' === typeof message || false === isBinary) {
                    ws.close(1003, 'RPC expects binary messages');
                    return;
                }
                connection.feed(message);
            });

            ws.on('error', error => {
                connection.close(error);
            });

            ws.on('close', () => {
                connection.close();
            });
        });

        return {
            close() {
                server.close();
            },
        };
    }
}

export class WebWorkerFactory {
    constructor(
        protected httpKernel: HttpKernel,
        public logger: LoggerInterface,
        protected rpcControllers: RpcControllers,
        protected injectorContext: InjectorContext,
        protected rpcServer: RpcServer,
        protected rpcKernel: RpcKernel,
    ) {}

    create(id: number, options: WebServerOptions): WebWorker {
        return new WebWorker(
            id,
            this.logger,
            this.httpKernel,
            this.rpcKernel,
            this.injectorContext,
            options,
            this.rpcServer,
        );
    }
}

export class WebMemoryWorkerFactory extends WebWorkerFactory {
    create(id: number, options: WebServerOptions): WebMemoryWorker {
        return new WebMemoryWorker(
            id,
            this.logger,
            this.httpKernel,
            this.rpcKernel,
            this.injectorContext,
            options,
            this.rpcServer,
        );
    }
}

export function createRpcConnection(
    rootScopedContext: InjectorContext,
    rpcKernel: RpcKernel,
    transport: TransportConnection,
    request?: HttpRequest,
) {
    const injector = rootScopedContext.createChildScope('rpc');
    injector.set(HttpRequest, request);
    injector.set(InjectorContext, injector);
    const connection = rpcKernel.createConnection(transport, injector);
    injector.set(SessionState, connection.sessionState);
    injector.set(RpcKernelConnection, connection);
    injector.set(RpcKernelBaseConnection, connection);

    return connection;
}

export class WebWorker {
    protected rpcListener?: RpcServerListener;
    protected server?: http.Server | https.Server;
    protected servers?: https.Server;

    //during shutdown, we don't want to accept new connections
    protected shuttingDown = false;
    protected activeRequests = 0;
    /** The responses not yet closed, with the method of the request each answers. */
    protected openResponses = new Map<HttpResponse, string>();

    protected compressionOptions = {
        level: 0,
        chunkSize: constants.Z_DEFAULT_CHUNK,
        memLevel: constants.Z_DEFAULT_MEMLEVEL,
        strategy: constants.Z_DEFAULT_STRATEGY,
        windowBits: constants.Z_DEFAULT_WINDOWBITS,
    };

    constructor(
        public readonly id: number,
        public logger: LoggerInterface,
        public httpKernel: HttpKernel,
        public rpcKernel: RpcKernel,
        protected injectorContext: InjectorContext,
        protected options: WebServerOptions,
        private rpcServer: RpcServer,
    ) {
        this.handleRequest = this.handleRequest.bind(this);

        if (this.options.compression) {
            this.compressionOptions.level = this.options.compression;
        }
    }

    handleRequest(request: HttpRequest, response: HttpResponse) {
        if (this.shuttingDown) {
            response.writeHead(503, 'Service Unavailable');
            response.end();
            return;
        }

        if (this.compressionOptions.level > 0) {
            // this modifies response object, so it must be called before any data is written
            compression(this.compressionOptions)(request, response, () => undefined);
        }

        this.activeRequests++;
        this.openResponses.set(response, request.method || '');
        response.on('close', () => {
            this.activeRequests--;
            this.openResponses.delete(response);
        });

        return this.httpKernel.handleRequest(request, response);
    }

    applyServerSettings(server: Server) {
        const config = this.options.http;
        if ('undefined' !== typeof config.timeout) server.timeout = config.timeout;
        if ('undefined' !== typeof config.requestTimeout) server.requestTimeout = config.requestTimeout;
        if ('undefined' !== typeof config.headersTimeout) server.headersTimeout = config.headersTimeout;
        if ('undefined' !== typeof config.maxHeadersCount) server.maxHeadersCount = config.maxHeadersCount;
        if ('undefined' !== typeof config.keepAliveTimeout) server.keepAliveTimeout = config.keepAliveTimeout;
        if ('undefined' !== typeof config.maxRequestsPerSocket)
            server.maxRequestsPerSocket = config.maxRequestsPerSocket;
    }

    start() {
        if (this.options.server) {
            this.server = this.options.server as Server;
            this.server.on('request', this.handleRequest);
        } else {
            if (this.options.ssl) {
                const options = this.options.sslOptions || {};

                if (this.options.selfSigned) {
                    const keyPath = join(this.options.varPath, `self-signed-${this.options.host}.key`);
                    const certificatePath = join(this.options.varPath, `self-signed-${this.options.host}.cert`);
                    if (existsSync(keyPath) && existsSync(certificatePath)) {
                        options.key = readFileSync(keyPath, 'utf8');
                        options.cert = readFileSync(certificatePath, 'utf8');
                    } else {
                        const attrs = [{ name: 'commonName', value: this.options.host }];
                        const pems = selfsigned.generate(attrs, { days: 365 });
                        options.cert = pems.cert;
                        options.key = pems.private;
                        writeFileSync(keyPath, pems.private, 'utf8');
                        writeFileSync(certificatePath, pems.cert, 'utf8');
                        this.logger.log(
                            `Self signed certificate for ${this.options.host} created at ${certificatePath}`,
                        );
                        this.logger.log(
                            `Tip: If you want to open this server via chrome for localhost, use chrome://flags/#allow-insecure-localhost`,
                        );
                    }
                }

                if (!options.key && this.options.sslKey) options.key = readFileSync(this.options.sslKey, 'utf8');
                if (!options.ca && this.options.sslCa) options.ca = readFileSync(this.options.sslCa, 'utf8');
                if (!options.cert && this.options.sslCertificate)
                    options.cert = readFileSync(this.options.sslCertificate, 'utf8');
                if (!options.crl && this.options.sslCrl) options.crl = readFileSync(this.options.sslCrl, 'utf8');

                this.servers = new https.Server(
                    Object.assign({ IncomingMessage: HttpRequest, ServerResponse: HttpResponse as any }, options),
                    this.handleRequest as any,
                );
                this.servers.requestTimeout;
                this.servers.listen(this.options.httpsPort || this.options.port, this.options.host);
            }

            const startHttpServer = !this.servers || (this.servers && this.options.httpsPort);
            if (startHttpServer) {
                this.server = new http.Server(
                    { IncomingMessage: HttpRequest, ServerResponse: HttpResponse as any },
                    this.handleRequest as any,
                );
                this.server.listen(this.options.port, this.options.host);
            }
        }

        if (this.servers) this.applyServerSettings(this.servers);
        if (this.server) this.applyServerSettings(this.server);

        this.startRpc();
    }

    private startRpc() {
        if (this.server) {
            this.rpcListener = this.rpcServer.start({ server: this.server }, (transport, request?: HttpRequest) => {
                if (this.shuttingDown) {
                    transport.close();
                    throw new Error('Server is shutting down');
                }
                return createRpcConnection(this.injectorContext, this.rpcKernel, transport, request);
            });
        }
        if (this.servers) {
            this.rpcListener = this.rpcServer.start({ server: this.servers }, (transport, request?: HttpRequest) => {
                if (this.shuttingDown) {
                    transport.close();
                    throw new Error('Server is shutting down');
                }
                return createRpcConnection(this.injectorContext, this.rpcKernel, transport, request);
            });
        }
    }

    /**
     * Ends the event-stream feeds that are open: a GET answered as `text/event-stream`.
     *
     * Such a response is a subscription, not a request being worked on. It never finishes by
     * itself, so a drain that waited for it would run out its whole time on every stop with one
     * browser tab open. Ended here, the client's `EventSource` reconnects by itself, and by then
     * the address leads to the instance that replaces this one. Only GET: any other method
     * answered as a stream (a POST whose result is sent in frames) is work in progress, and is
     * waited for like every other request.
     */
    protected endEventStreamFeeds(): number {
        let ended = 0;
        for (const [response, method] of this.openResponses) {
            if (method !== 'GET' || response.writableEnded || response.destroyed) continue;
            // Headers given to writeHead() alone are not kept for getHeader(); the block that
            // was sent is.
            const sent: unknown = (response as { _header?: unknown })._header;
            const type = response.getHeader('content-type');
            const isFeed =
                (typeof type === 'string' && type.toLowerCase().startsWith('text/event-stream')) ||
                (typeof sent === 'string' && /^content-type:\s*text\/event-stream/im.test(sent));
            if (!isFeed) continue;
            response.end();
            ended++;
        }
        return ended;
    }

    /**
     * The first step of a graceful stop: new requests are turned away (503), open event-stream
     * feeds are ended, and the requests in flight get up to `gracefulShutdownTimeout` seconds
     * to finish.
     *
     * It is its own step because it has to come BEFORE the shutdown events, not after them:
     * `onServerShutdown` is where an application closes what its requests are using (a
     * database pool, an id lease, a queue). Dispatched first, it pulled those from under a
     * request that was half way through, and the request failed between two of its writes.
     * Safe to call more than once.
     */
    async drain() {
        if (this.options.server && this.server) {
            this.server.off('request', this.handleRequest);
        }

        this.shuttingDown = true;
        // Their 'close' arrives once the last bytes are flushed: give it a moment before counting.
        if (this.endEventStreamFeeds()) await sleep(0.05);
        //wait until all http requests are finished
        if (this.activeRequests) {
            this.logger.log(
                `Waiting ${this.options.gracefulShutdownTimeout}s for all ${this.activeRequests} http requests to finish ...`,
            );
            const started = Date.now();
            while (this.activeRequests) {
                //if timeout is exceeded
                if (
                    this.options.gracefulShutdownTimeout &&
                    (Date.now() - started) / 1000 > this.options.gracefulShutdownTimeout
                ) {
                    this.logger.log(
                        `Timeout of ${this.options.gracefulShutdownTimeout}s exceeded. Closing ${this.activeRequests} open http requests.`,
                    );
                    break;
                }
                await sleep(0.1);
                // A feed whose headers went out after the drain began.
                this.endEventStreamFeeds();
            }
        }
    }

    async close(graceful = false) {
        if (graceful) await this.drain();
        if (this.rpcListener) await this.rpcListener.close();
        if (this.server) this.server.close();
        if (this.servers) this.servers.close();
    }
}

export class WebMemoryWorker extends WebWorker {
    start() {}
}
