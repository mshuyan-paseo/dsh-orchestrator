/**
 * Minimal typings for the `ws` package, which ships no declaration file.
 *
 * v0.7.5 (#13415): the server dials the daemon's private local IPC (Windows named pipe /
 * Unix socket) with `ws` using the upstream 21b2705 shape — a fixed `ws://localhost/ws`
 * URL plus `createConnection: () => net.connect(socketPath)`. Empirically (real named-pipe
 * probe on this host) the `socketPath` option alone is NOT stable on Windows pipes with
 * ws 8.23.2, while createConnection is. `ws` is pinned to the exact version shipped by
 * @getpaseo/client (8.23.2), mirroring remote-workspaces-sidebar's server/ws.d.ts pattern.
 * The integration tests also use WebSocketServer; this declaration covers exactly the
 * surface both consume, without pulling in @types/ws.
 */
declare module "ws" {
  import type { Server } from "node:http";
  import type { Socket } from "node:net";

  export interface WebSocketOptions {
    socketPath?: string;
    /** Upstream 21b2705 IPC dial shape: net.connect to a Unix socket / named pipe. */
    createConnection?: () => Socket;
    maxPayload?: number;
    headers?: Record<string, string>;
    agent?: unknown;
  }

  export class WebSocket {
    constructor(
      address: string,
      protocols?: string | readonly string[],
      options?: WebSocketOptions,
    );
    readyState: number;
    bufferedAmount: number;
    binaryType: string;
    send(data: string | Uint8Array | ArrayBuffer): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    addEventListener(type: string, listener: (event: any) => void): void;
    removeEventListener(type: string, listener: (event: any) => void): void;
  }

  export class WebSocketServer {
    constructor(options: { server: Server; path?: string });
    clients: Set<WebSocket>;
    on(event: "connection", listener: (socket: WebSocket, request: unknown) => void): this;
    close(callback?: () => void): void;
  }
}
