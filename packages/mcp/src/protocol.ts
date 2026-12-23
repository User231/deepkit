/**
 * The Model Context Protocol as this package speaks it — revision 2026-07-28, the
 * STATELESS protocol: every request carries its protocol version and the client's
 * capabilities in `_meta`, the server answers each request on its own, and there is
 * no `initialize` handshake and no session. The shapes here are the specification's
 * (https://modelcontextprotocol.io/specification/2026-07-28); what the server does
 * with them is `server.ts`.
 */
import { DeepkitError } from '@deepkit/core';

/** The one revision served. A legacy `initialize` is answered with an error naming it. */
export const MCP_PROTOCOL_VERSION = '2026-07-28';
export const MCP_SUPPORTED_VERSIONS: readonly string[] = [MCP_PROTOCOL_VERSION];

/** The reserved `_meta` keys (basic/index.md § _meta). */
export const META = {
    protocolVersion: 'io.modelcontextprotocol/protocolVersion',
    clientInfo: 'io.modelcontextprotocol/clientInfo',
    clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
    serverInfo: 'io.modelcontextprotocol/serverInfo',
    logLevel: 'io.modelcontextprotocol/logLevel',
    progressToken: 'progressToken',
    traceparent: 'traceparent',
} as const;

/** JSON-RPC 2.0 codes MCP uses, plus the codes the specification reserves for itself. */
export const ERROR = {
    parse: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internal: -32603,
    /** The mirrored HTTP headers disagree with the body, or one is missing (Streamable HTTP). */
    headerMismatch: -32020,
    missingClientCapability: -32021,
    unsupportedProtocolVersion: -32022,
} as const;

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
    jsonrpc: '2.0';
    id: JsonRpcId;
    method: string;
    params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
    jsonrpc: '2.0';
    method: string;
    params?: Record<string, unknown>;
}

export interface JsonRpcError {
    code: number;
    message: string;
    data?: unknown;
}

export type JsonRpcResponse =
    | { jsonrpc: '2.0'; id: JsonRpcId; result: Record<string, unknown> }
    | { jsonrpc: '2.0'; id: JsonRpcId | null; error: JsonRpcError };

export interface Implementation {
    name: string;
    version: string;
    title?: string;
    description?: string;
}

/** What `tools/list` says about one tool. */
export interface ToolDefinition {
    name: string;
    title?: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    annotations?: ToolAnnotations;
}

/** Hints about a tool's behaviour — untrusted by the client unless the server is. */
export interface ToolAnnotations {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}

export interface ResourceDefinition {
    uri: string;
    name: string;
    title?: string;
    description?: string;
    mimeType?: string;
}

export interface ResourceTemplateDefinition {
    uriTemplate: string;
    name: string;
    title?: string;
    description?: string;
    mimeType?: string;
}

export type ContentBlock =
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'resource_link'; uri: string; name: string; description?: string; mimeType?: string }
    | { type: 'resource'; resource: ResourceContents };

export type ResourceContents =
    | { uri: string; mimeType?: string; text: string }
    | { uri: string; mimeType?: string; blob: string };

/** The caching hint every CacheableResult carries (basic/index.md § CacheableResult). */
export interface CacheHint {
    /** `private`: reusable only within the same authorization context; `public`: by any cache, across callers. */
    cacheScope: 'private' | 'public';
    /** How long the client MAY treat the result as fresh, in milliseconds; 0 = stale at once. */
    ttlMs: number;
}

/**
 * The methods whose result is a CacheableResult in this revision. The specification
 * makes `cacheScope` and `ttlMs` REQUIRED on each of them, and a strict client refuses
 * a result without them: the official Python SDK (mcp 2.0.0) fails `tools/list` with
 * "ListToolsResult: cacheScope Field required, ttlMs Field required". Lenient clients
 * (Claude Code) never noticed, which is how this server shipped without them.
 */
export const CACHEABLE_METHODS: readonly string[] = [
    'server/discover',
    'tools/list',
    'resources/list',
    'resources/templates/list',
    'resources/read',
    'prompts/list',
];

/**
 * The hint this package answers: `private`, because a tool list may be filtered per
 * caller (`listable`) and a resource may carry the caller's data; `0`, because nothing
 * here promises a list or a resource is still the same a moment later.
 */
export const CACHE_HINT: Readonly<CacheHint> = { cacheScope: 'private', ttlMs: 0 };

/** The hint `method`'s result must carry, or nothing when its result is not cacheable (`tools/call`, `ping`). */
export function cacheHintFor(method: string): CacheHint | undefined {
    return CACHEABLE_METHODS.includes(method) ? { ...CACHE_HINT } : undefined;
}

export interface ServerCapabilities {
    tools?: { listChanged?: boolean };
    resources?: { listChanged?: boolean; subscribe?: boolean };
    prompts?: { listChanged?: boolean };
}

/**
 * A PROTOCOL error — the request itself is wrong (an unknown method, a malformed
 * call, an unsupported version). Answered as a JSON-RPC error, with the HTTP status
 * the Streamable HTTP binding sends for it. A tool's OWN failure is never one of
 * these: it is a tool result with `isError: true`, which the model can act on.
 */
export class McpProtocolError extends DeepkitError {
    constructor(
        /** The JSON-RPC error code — the wire's; `DeepkitError.code` is the class's own `DK-MCP001`. */
        public readonly rpcCode: number,
        message: string,
        public readonly httpStatus: number = 400,
        public readonly data?: unknown,
    ) {
        super('DK-MCP001', message);
        this.name = 'McpProtocolError';
        this.rpcMessage = message;
    }

    /** The message as the wire carries it — `DeepkitError.message` appends the code and a docs link, which a JSON-RPC error has fields for. */
    readonly rpcMessage: string;

    toJsonRpc(): JsonRpcError {
        return this.data === undefined
            ? { code: this.rpcCode, message: this.rpcMessage }
            : { code: this.rpcCode, message: this.rpcMessage, data: this.data };
    }
}

export const unsupportedVersion = (requested: unknown): McpProtocolError =>
    new McpProtocolError(ERROR.unsupportedProtocolVersion, 'Unsupported protocol version', 400, {
        supported: [...MCP_SUPPORTED_VERSIONS],
        requested,
    });

export const methodNotFound = (method: string, hint?: string): McpProtocolError =>
    new McpProtocolError(ERROR.methodNotFound, `Method not found: ${method}${hint ? ` — ${hint}` : ''}`, 404);

export const invalidParams = (message: string, data?: unknown): McpProtocolError =>
    new McpProtocolError(ERROR.invalidParams, message, 400, data);

export const invalidRequest = (message: string): McpProtocolError =>
    new McpProtocolError(ERROR.invalidRequest, message, 400);
