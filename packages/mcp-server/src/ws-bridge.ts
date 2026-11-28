import crypto from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import type { RpcRequest, RpcResponse } from '@agy-browser/shared';

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export class ExtensionWsBridge {
  private wss: WebSocketServer | null = null;
  private activeSocket: WebSocket | null = null;
  private readonly pending = new Map<string, PendingCall>();

  constructor(
    private readonly port: number,
    private readonly expectedToken: string
  ) {
    if (!expectedToken || !expectedToken.trim()) {
      throw new Error('Token de pareamento obrigatorio para iniciar o servidor WebSocket local.');
    }
  }

  async start(): Promise<void> {
    if (this.wss) return;

    await new Promise<void>((resolve, reject) => {
      const server = new WebSocketServer({
        host: '127.0.0.1',
        port: this.port,
        maxPayload: 8 * 1024 * 1024,
        verifyClient: (info, done) => {
          const origin = (info.origin || '').toLowerCase();
          // Bloqueia CSWSH: sites http/https nao podem conectar na ponte local; apenas extensoes ou clientes locais.
          if (origin.startsWith('http://') || origin.startsWith('https://')) {
            done(false, 403, 'Forbidden Origin');
            return;
          }
          done(true);
        }
      });

      server.once('listening', () => {
        this.wss = server;
        resolve();
      });

      server.once('error', (err) => {
        reject(err);
      });

      server.on('connection', (socket) => {
        let authenticated = false;

        const handshakeTimeout = setTimeout(() => {
          if (!authenticated) {
            socket.close(4001, 'Handshake timeout');
          }
        }, 5000);

        socket.on('message', (raw) => {
          let msg: (RpcRequest & Partial<RpcResponse>) | null = null;
          try {
            msg = JSON.parse(raw.toString('utf8')) as RpcRequest & Partial<RpcResponse>;
          } catch {
            return;
          }

          if (msg.type === 'handshake') {
            const incoming = String(msg.token || '');
            const valid =
              incoming.length === this.expectedToken.length &&
              crypto.timingSafeEqual(Buffer.from(incoming), Buffer.from(this.expectedToken));

            if (!valid) {
              clearTimeout(handshakeTimeout);
              socket.send(
                JSON.stringify({
                  id: msg.id,
                  type: 'handshake',
                  ok: false,
                  error: 'Token de pareamento invalido.'
                })
              );
              socket.close(4001, 'Unauthorized');
              return;
            }

            authenticated = true;
            clearTimeout(handshakeTimeout);
            this.activeSocket = socket;
            socket.send(JSON.stringify({ id: msg.id, type: 'handshake', ok: true }));
            return;
          }

          if (!authenticated) {
            socket.close(4001, 'Handshake obrigatorio');
            return;
          }

          if (msg.id && typeof msg.ok === 'boolean') {
            const pending = this.pending.get(msg.id);
            if (!pending) return;
            this.pending.delete(msg.id);
            clearTimeout(pending.timer);
            if (msg.ok) {
              pending.resolve(msg.result);
            } else {
              pending.reject(new Error(msg.error || 'Erro desconhecido na extensao.'));
            }
          }
        });

        socket.on('close', () => {
          clearTimeout(handshakeTimeout);
          if (this.activeSocket === socket) {
            this.activeSocket = null;
          }
        });
      });
    });
  }

  isConnected(): boolean {
    return Boolean(this.activeSocket && this.activeSocket.readyState === this.activeSocket.OPEN);
  }

  async callTool(tool: string, args: Record<string, unknown>, timeoutMs = 130000): Promise<unknown> {
    if (!this.isConnected() || !this.activeSocket) {
      throw new Error(
        'Extensao AGY Browser nao conectada. Abra o Chrome, clique no icone AGY Browser e verifique o pareamento na aba Politicas & Ponte.'
      );
    }

    const id = crypto.randomUUID();
    const request: RpcRequest = {
      id,
      type: 'tool_call',
      tool,
      args
    };

    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout aguardando resposta da ferramenta "${tool}".`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.activeSocket!.send(JSON.stringify(request));
    });
  }

  async stop(): Promise<void> {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Servidor MCP encerrado.'));
      this.pending.delete(id);
    }
    await new Promise<void>((resolve) => {
      if (!this.wss) {
        resolve();
        return;
      }
      this.wss.close(() => {
        this.wss = null;
        resolve();
      });
    });
  }
}
