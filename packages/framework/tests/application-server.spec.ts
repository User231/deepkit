import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it, test } from 'node:test';

import { App } from '@deepkit/app';
import { sleep } from '@deepkit/core';
import { HttpRequest, HttpResponse, http } from '@deepkit/http';
import { InjectorContext } from '@deepkit/injector';
import { ConsoleTransport, Logger, MemoryLoggerTransport } from '@deepkit/logger';
import { rpc } from '@deepkit/rpc';
import { expect, jest } from '@deepkit/run/expect';

import { ApplicationServer, onServerBootstrap, onServerBootstrapDone, onServerMainBootstrap, onServerMainBootstrapDone, onServerShutdown } from '../src/application-server.js';
import { FrameworkModule } from '../src/module.js';
import { createTestingApp } from '../src/testing.js';
import { RpcServer, RpcServerInterface, WebSocketRoutes, WebWorker } from '../src/worker.js';

// node:test note: jest.mock('ws') is not portable. node:test's mock.module() only intercepts
// relative specifiers (not bare node_modules ids like 'ws') under the @deepkit/run loader, so the
// two `RpcServer` tests below assert via the `RpcServer.createWebSocketServer()` DI seam instead of
// module-mocking `ws`. Most other tests use createTestingApp() (WebMemoryWorkerFactory — no real
// HTTP/TCP server) and need no mocks.

Error.stackTraceLimit = 50;

describe('application-server', () => {
    afterEach(() => {
        jest.clearAllMocks();
    });

    test('testing app api', async () => {
        @rpc.controller('test')
        class MyController {
            constructor(protected logger: Logger) {}

            @rpc.action()
            foo() {
                this.logger.log('bar');
                return 'bar';
            }
        }

        const testing = createTestingApp({ controllers: [MyController] });
        await testing.startServer();

        const client = testing.createRpcClient();
        const controller = client.controller<MyController>('test');

        expect(await controller.foo()).toBe('bar');
        expect(testing.app.get(MemoryLoggerTransport).messageStrings.includes('bar'));
        await testing.stopServer();
    });

    test('bootstrap events fire exactly once in single-process start', async () => {
        // Regression: start() dispatched onServerBootstrap before the cluster branch AND
        // again inside the single-process (workers=0) branch, so every bootstrap listener
        // ran twice on a plain start.
        const counts = { bootstrap: 0, main: 0, done: 0, mainDone: 0 };

        const testing = createTestingApp({});
        testing.app.listen(onServerBootstrap, () => void counts.bootstrap++);
        testing.app.listen(onServerMainBootstrap, () => void counts.main++);
        testing.app.listen(onServerBootstrapDone, () => void counts.done++);
        testing.app.listen(onServerMainBootstrapDone, () => void counts.mainDone++);

        await testing.startServer();
        expect(counts).toEqual({ bootstrap: 1, main: 1, done: 1, mainDone: 1 });
        await testing.stopServer();
    });

    test('a graceful close lets a request in flight finish before the shutdown listeners run', async () => {
        // Regression: the shutdown events were dispatched BEFORE the HTTP worker waited for its
        // requests. `onServerShutdown` is where an application closes what requests use, so a
        // request half way through lost its database between two writes (a production deploy,
        // 2026-12-20: a member was joined and never given access).
        const order: string[] = [];
        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));
        let entered = () => {};
        const inFlight = new Promise<void>(resolve => (entered = resolve));

        class SlowController {
            @http.GET('/slow')
            async slow() {
                entered();
                await held;
                order.push('request finished');
                return 'done';
            }
        }

        const app = new App({
            controllers: [SlowController],
            imports: [new FrameworkModule({ port: 0, host: '127.0.0.1', broker: { startOnBootstrap: false } })],
        });
        app.listen(onServerShutdown, () => void order.push('shutdown listeners'));
        const applicationServer = app.get(ApplicationServer);
        await applicationServer.start();
        const { server } = applicationServer.getHttpWorker() as unknown as { server: Server };
        if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slow`;

        const response = fetch(url);
        await inFlight;
        const closing = applicationServer.close(true);
        await sleep(0.05);
        expect(order).toEqual([]);
        // A request that arrives while the server drains is turned away, not started.
        expect((await fetch(url)).status).toBe(503);

        release();
        expect((await response).status).toBe(200);
        await closing;
        expect(order).toEqual(['request finished', 'shutdown listeners']);
    });

    test('a graceful close ends an open event-stream feed at once, and waits for a request answered in frames', async () => {
        // A GET event stream is a subscription that never finishes: waited for, it used up the
        // whole drain on every stop. A POST answered as a stream is work, and is not cut.
        const order: string[] = [];
        let release = () => {};
        const held = new Promise<void>(resolve => (release = resolve));

        class StreamController {
            @http.GET('/feed')
            feed(response: HttpResponse) {
                // writeHead() alone: these headers are not readable through getHeader().
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.write(': connected\n\n');
            }

            @http.POST('/work')
            async work(response: HttpResponse) {
                response.setHeader('Content-Type', 'text/event-stream');
                response.write('data: started\n\n');
                await held;
                order.push('work finished');
                response.end('data: done\n\n');
            }
        }

        const app = new App({
            controllers: [StreamController],
            imports: [
                new FrameworkModule({
                    port: 0,
                    host: '127.0.0.1',
                    gracefulShutdownTimeout: 10,
                    broker: { startOnBootstrap: false },
                }),
            ],
        });
        app.listen(onServerShutdown, () => void order.push('shutdown listeners'));
        const applicationServer = app.get(ApplicationServer);
        await applicationServer.start();
        const { server } = applicationServer.getHttpWorker() as unknown as { server: Server };
        if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        const feed = await fetch(`${base}/feed`);
        const feedReader = feed.body!.getReader();
        await feedReader.read(); // the ': connected' frame: the feed is open
        const work = await fetch(`${base}/work`, { method: 'POST' });

        const started = Date.now();
        const closing = applicationServer.close(true);
        // The feed is ended by the server, long before the drain's 10 seconds.
        const feedEnded = (async () => {
            while (!(await feedReader.read()).done);
        })();
        await Promise.race([
            feedEnded,
            sleep(3).then(() => {
                throw new Error('the drain did not end the open feed');
            }),
        ]);
        expect(Date.now() - started).toBeLessThan(2000);
        // The work in frames is still running, and nothing has been shut down under it.
        await sleep(0.2);
        expect(order).toEqual([]);

        release();
        expect(await work.text()).toContain('data: done');
        await closing;
        expect(order).toEqual(['work finished', 'shutdown listeners']);
        expect(Date.now() - started).toBeLessThan(5000);
    });

    test('basic controller', async () => {
        let createdControllers = 0;

        @rpc.controller('test')
        class MyController {
            constructor() {
                createdControllers++;
            }

            @rpc.action()
            foo() {
                return 'bar';
            }
        }

        const app = createTestingApp({
            controllers: [MyController],
            imports: [
                new FrameworkModule({
                    broker: { startOnBootstrap: false },
                }),
            ],
        }).app;
        const applicationServer = app.get(ApplicationServer);
        const injectorContext = app.get(InjectorContext);
        const controller = injectorContext.createChildScope('rpc').get(MyController);
        expect(controller.foo()).toBe('bar');

        createdControllers = 0;

        expect(createdControllers).toBe(0);

        await applicationServer.start();

        {
            const client = applicationServer.createClient();

            const controller = client.controller<MyController>('test');
            const a = await controller.foo();
            expect(a).toBe('bar');
            expect(createdControllers).toBe(1);
            client.disconnect();
        }

        {
            const client = applicationServer.createClient();

            const controller = client.controller<MyController>('test');
            const a = await controller.foo();
            expect(a).toBe('bar');
            expect(createdControllers).toBe(2);
            client.disconnect();
        }

        await applicationServer.close();
    });

    describe('http worker', () => {
        test('needed for publicDir', async () => {
            const testing = createTestingApp({
                controllers: [],
                imports: [new FrameworkModule({ publicDir: 'public' })],
            });

            await testing.startServer();
            const applicationServer = testing.app.get(ApplicationServer);
            expect(applicationServer.getWorker()).toBeInstanceOf(WebWorker);
            await testing.stopServer();
        });

        test('graceful shutdown succeeds', async () => {
            class MyController {
                @http.GET()
                async get() {
                    await sleep(0.2);
                    return 'wait-for-me';
                }
            }

            const testing = createTestingApp({
                controllers: [MyController],
                imports: [new FrameworkModule({ publicDir: 'public', gracefulShutdownTimeout: 1 })],
            });

            await testing.startServer();
            const request1 = testing.request(HttpRequest.GET('/'));
            await testing.stopServer(true);
            expect(testing.getLogger().messages.some(v => v.message.includes('Waiting 1s for all 1'))).toBe(true);
            expect(testing.getLogger().messages.some(v => v.message.includes('Timeout of 1s exceeded'))).toBe(false);
            expect((await request1).json).toBe('wait-for-me');
        });

        test('graceful shutdown fails', async () => {
            class MyController {
                @http.GET()
                async get() {
                    await sleep(1.2);
                    return 'wait-for-me';
                }
            }

            const testing = createTestingApp({
                controllers: [MyController],
                imports: [new FrameworkModule({ publicDir: 'public', gracefulShutdownTimeout: 1 })],
            });

            await testing.startServer();
            const request1 = testing.request(HttpRequest.GET('/'));
            await testing.stopServer(true);
            expect(testing.getLogger().messages.some(v => v.message.includes('Waiting 1s for all 1'))).toBe(true);
            expect(testing.getLogger().messages.some(v => v.message.includes('Timeout of 1s exceeded'))).toBe(true);
        });

        test('not needed without controllers or publicDir', async () => {
            const testing = createTestingApp({
                controllers: [],
            });

            await testing.startServer();
            const applicationServer = testing.app.get(ApplicationServer);
            expect(() => applicationServer.getWorker()).toThrow();
            await testing.stopServer();
        });
    });

    describe('RpcServer', () => {
        // These were ported from jest.mock('ws'). node:test's mock.module() does NOT intercept
        // bare node_modules specifiers (only relative paths) under the @deepkit/run loader, so we
        // assert via the `RpcServer` DI seam instead: a custom `provide: RpcServer` replaces the
        // default, and `RpcServer.createWebSocketServer()` is the overridable hook that decides
        // whether the real `ws.Server` is constructed.
        test('should use custom implementation when provided', async () => {
            const onMock = jest.fn();
            const wsServerMock = {
                on: onMock,
            };

            const rpcServerMock: RpcServerInterface = {
                start: jest.fn((options: any, createRpcConnection: any) =>
                    wsServerMock.on('connection', (ws: any, req: HttpRequest) => {
                        createRpcConnection({
                            write: jest.fn(),
                            close: jest.fn(),
                            bufferedAmount: jest.fn(),
                            clientAddress: jest.fn(),
                        });
                    }),
                ),
            };

            @rpc.controller('test')
            class MyController {}

            const app = new App({
                controllers: [MyController],
                providers: [
                    {
                        provide: RpcServer,
                        useValue: rpcServerMock,
                    },
                ],
                imports: [
                    new FrameworkModule({
                        broker: { startOnBootstrap: false },
                    }),
                ],
            });
            const applicationServer = app.get(ApplicationServer);
            await applicationServer.start();

            // custom RpcServer.start() ran, registered a single connection handler, and the
            // default ws-backed implementation was never reached (no real ws.Server constructed).
            expect(rpcServerMock.start).toHaveBeenCalledTimes(1);
            expect(onMock).toHaveBeenCalledTimes(1);

            await applicationServer.close();
        });

        test('should use default implementation via ws when not specified', async () => {
            // Subclass the real RpcServer and override only the ws-construction seam so we can
            // observe it without binding a real ws/http port. Default DI resolves `RpcServer`,
            // so providing this subclass exercises the production start()/createWebSocketServer()
            // path exactly.
            const createServerCalls: any[] = [];
            class SpyRpcServer extends RpcServer {
                protected createWebSocketServer(options: any): any {
                    createServerCalls.push(options);
                    // minimal ws.Server stand-in: start() only calls `.on('connection', ...)`,
                    // and the listener's close() calls `.close()`.
                    return {
                        on: jest.fn(),
                        close: jest.fn(),
                    };
                }
            }

            @rpc.controller('test')
            class MyController {}

            const app = new App({
                controllers: [MyController],
                providers: [
                    {
                        provide: RpcServer,
                        useClass: SpyRpcServer,
                    },
                ],
                imports: [
                    new FrameworkModule({
                        broker: { startOnBootstrap: false },
                    }),
                ],
            });
            const applicationServer = app.get(ApplicationServer);
            await applicationServer.start();

            // the default code path constructed exactly one ws server via createWebSocketServer().
            expect(createServerCalls.length).toBe(1);

            await applicationServer.close();
        });

        test('builds its WebSocket server with the configured message limit, and with none when unset', async () => {
            // A socket message was read at any size `ws` allows (100 MiB) whatever `maxPayload` said:
            // the option was declared in the config and never handed to the server.
            async function optionsWith(maxPayload: number | undefined): Promise<any> {
                const createServerCalls: any[] = [];
                class SpyRpcServer extends RpcServer {
                    protected createWebSocketServer(options: any): any {
                        createServerCalls.push(options);
                        return { on: jest.fn(), close: jest.fn() };
                    }
                }

                @rpc.controller('test')
                class MyController {}

                const app = new App({
                    controllers: [MyController],
                    providers: [{ provide: RpcServer, useClass: SpyRpcServer }],
                    imports: [
                        new FrameworkModule({
                            broker: { startOnBootstrap: false },
                            ...(maxPayload === undefined ? {} : { maxPayload }),
                        }),
                    ],
                });
                const applicationServer = app.get(ApplicationServer);
                await applicationServer.start();
                await applicationServer.close();
                expect(createServerCalls.length).toBe(1);
                return createServerCalls[0];
            }

            expect((await optionsWith(4096)).maxPayload).toBe(4096);
            expect('maxPayload' in (await optionsWith(undefined))).toBe(false);
        });

        test('refuses a text frame instead of feeding it to the binary reader', () => {
            // The RPC WebSocket server answers EVERY upgrade path of the app's port, so a client
            // of some other protocol (graphql-ws, socket.io) lands here and opens with a TEXT
            // frame. `ws@7` hands text over as a string and `ws@8` as a Buffer with isBinary=false;
            // both index into character codes, which the BSON reader decodes as a nonsense
            // document size. Refuse the frame at the transport with the close code that says so.
            const socketListeners = new Map<string, Function>();
            const socket = {
                on: (event: string, callback: Function) => void socketListeners.set(event, callback),
                close: jest.fn(),
                send: jest.fn(),
                bufferedAmount: 0,
            };

            let onConnection: Function | undefined;
            class FakeRpcServer extends RpcServer {
                protected createWebSocketServer(): any {
                    return {
                        on: (event: string, callback: Function) => {
                            if ('connection' === event) onConnection = callback;
                        },
                        close: jest.fn(),
                    };
                }
            }

            const fed: Uint8Array[] = [];
            new FakeRpcServer().start({}, () => ({ feed: (message: Uint8Array) => void fed.push(message) }) as any);
            onConnection!(socket, { getRemoteAddress: () => '127.0.0.1' } as unknown as HttpRequest);

            const onMessage = socketListeners.get('message')!;

            onMessage('{"type":"connection_init"}');
            expect(fed).toHaveLength(0);
            expect(socket.close).toHaveBeenCalledWith(1003, 'RPC expects binary messages');

            onMessage(Buffer.from('{"type":"connection_init"}'), false);
            expect(fed).toHaveLength(0);

            // A binary frame is still an RPC message and reaches the kernel connection.
            onMessage(new Uint8Array([5, 0, 0, 0, 0]), true);
            expect(fed).toHaveLength(1);
        });

        it('hands the sockets of a registered path to its route, and no other', () => {
            // The RPC WebSocket server answers every upgrade path, so a second protocol on the port
            // (GraphQL subscriptions) had nowhere to live. A route takes ONE exact path; what it
            // takes never becomes an RPC connection, and every other path still does.
            let onConnection: Function | undefined;
            class FakeRpcServer extends RpcServer {
                protected createWebSocketServer(): any {
                    return {
                        on: (event: string, callback: Function) => {
                            if ('connection' === event) onConnection = callback;
                        },
                        close: jest.fn(),
                    };
                }
            }
            const socketOf = () => ({ on: jest.fn(), close: jest.fn(), send: jest.fn(), bufferedAmount: 0, protocol: '' });

            const routes = new WebSocketRoutes();
            const taken: Array<{ socket: unknown; url: string | undefined }> = [];
            routes.add({ path: '/graphql', connection: (socket, request) => void taken.push({ socket, url: request.url }) });
            expect(() => routes.add({ path: '/graphql', connection: () => undefined })).toThrow('already registered');

            const rpcConnections: unknown[] = [];
            new FakeRpcServer(routes).start({}, transport => (rpcConnections.push(transport), { feed: jest.fn(), close: jest.fn() }) as any);

            const routed = socketOf();
            onConnection!(routed, { url: '/graphql', getRemoteAddress: () => '127.0.0.1' } as unknown as HttpRequest);
            const routedWithQuery = socketOf();
            onConnection!(routedWithQuery, { url: '/graphql?x=1', getRemoteAddress: () => '127.0.0.1' } as unknown as HttpRequest);
            expect(taken.map(entry => entry.socket)).toEqual([routed, routedWithQuery]);
            expect(rpcConnections).toHaveLength(0);
            // The route owns the socket: the RPC transport attached no listener to it.
            expect(routed.on).not.toHaveBeenCalled();

            for (const url of ['/', '/graphql/x', '/graphqlx', undefined]) {
                onConnection!(socketOf(), { url, getRemoteAddress: () => '127.0.0.1' } as unknown as HttpRequest);
            }
            expect(rpcConnections).toHaveLength(4);
            expect(taken).toHaveLength(2);
        });

        it('agrees the subprotocol a route speaks, wherever the client listed it', () => {
            // `ws` agrees the FIRST subprotocol a client offers. A client that speaks two (Python's
            // `gql` offers `graphql-ws` and then `graphql-transport-ws`) was so agreed the one the
            // route does not speak, and refused. A route that names its protocols chooses among the
            // offered ones; every other upgrade keeps the first offered.
            let options: any;
            class FakeRpcServer extends RpcServer {
                protected createWebSocketServer(given: any): any {
                    options = given;
                    return { on: jest.fn(), close: jest.fn() };
                }
            }
            const routes = new WebSocketRoutes();
            routes.add({ path: '/graphql', protocols: ['graphql-transport-ws'], connection: () => undefined });
            routes.add({ path: '/plain', connection: () => undefined });
            new FakeRpcServer(routes).start({}, () => ({ feed: jest.fn(), close: jest.fn() }) as any);

            const agreed = (offered: Iterable<string>, url: string | undefined) => options.handleProtocols(offered, { url });
            // `ws@7` hands the offer over as an array, `ws@8` as a Set.
            expect(agreed(['graphql-ws', 'graphql-transport-ws'], '/graphql')).toBe('graphql-transport-ws');
            expect(agreed(new Set(['graphql-ws', 'graphql-transport-ws']), '/graphql?x=1')).toBe('graphql-transport-ws');
            expect(agreed(['graphql-transport-ws'], '/graphql')).toBe('graphql-transport-ws');
            // None of the route's protocols offered: none agreed, and the route decides.
            expect(agreed(['graphql-ws'], '/graphql')).toBe(false);
            // A route that names none, and the RPC socket: the first offered, as before.
            expect(agreed(['b', 'a'], '/plain')).toBe('b');
            expect(agreed(new Set(['b', 'a']), '/')).toBe('b');
            expect(agreed([], '/')).toBe(false);
            expect(agreed(['b'], undefined)).toBe('b');
        });
    });
});

describe('createTestingApp', () => {
    it('should setup the logger correctly', async () => {
        const loggerRemoveTransportSpy = jest.spyOn(Logger.prototype, 'removeTransport');
        const loggerAddTransportSpy = jest.spyOn(Logger.prototype, 'addTransport');
        const facade = createTestingApp({});
        await facade.startServer();
        expect(loggerAddTransportSpy).toHaveBeenCalledWith(expect.any(MemoryLoggerTransport));
        expect(loggerRemoveTransportSpy).toHaveBeenCalledWith(expect.any(ConsoleTransport));
    });
});
