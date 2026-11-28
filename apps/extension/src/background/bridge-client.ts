import type { RpcRequest, RpcResponse } from '@agy-browser/shared';
import { getSettings, updateSessionState } from './storage.js';
import { executeTool } from './tool-executor.js';

const RECONNECT_ALARM = 'agy-bridge-reconnect';

let ws: WebSocket | null = null;
let nativePort: chrome.runtime.Port | null = null;
let manualDisconnect = false;

function notifySidePanelSession(state: unknown): void {
  try {
    chrome.runtime.sendMessage({ type: 'SESSION_UPDATED', payload: state }).catch(() => {});
  } catch {
    // Side panel pode nao estar aberto.
  }
}

async function handleRpcRequest(req: RpcRequest): Promise<RpcResponse> {
  if (req.type === 'ping') {
    return { id: req.id, ok: true, result: { pong: Date.now() } };
  }

  if (req.type === 'tool_call' && req.tool) {
    try {
      const result = await executeTool(req.tool, req.args || {}, 'mcp');
      return { id: req.id, ok: true, result };
    } catch (err) {
      return {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  return { id: req.id, ok: false, error: 'Mensagem RPC invalida.' };
}

async function setConnected(
  connected: boolean,
  transport: 'websocket' | 'native' | 'disconnected',
  lastBridgeError?: string
): Promise<void> {
  const next = await updateSessionState({
    bridgeConnected: connected,
    bridgeTransport: transport,
    lastBridgeError
  });
  notifySidePanelSession(next);
}

function connectWebSocket(wsUrl: string, pairingToken: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const socket = new WebSocket(wsUrl);
      let settled = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      const timeout = setTimeout(() => {
        try {
          socket.close();
        } catch {
          // ignore
        }
        finish(false);
      }, 3500);

      socket.addEventListener('open', async () => {
        clearTimeout(timeout);
        ws = socket;
        const handshake: RpcRequest = {
          id: crypto.randomUUID(),
          type: 'handshake',
          token: pairingToken,
          clientName: 'agy-browser-extension'
        };
        socket.send(JSON.stringify(handshake));
        await setConnected(true, 'websocket', undefined);
        finish(true);
      });

      socket.addEventListener('message', async (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as RpcRequest & { ok?: boolean; error?: string };
          if (!msg || !msg.type) return;
          if (msg.type === 'handshake' && msg.ok === false) {
            await setConnected(false, 'disconnected', msg.error || 'Token de pareamento recusado.');
            socket.close();
            return;
          }
          if (msg.type === 'ping' || msg.type === 'tool_call') {
            const response = await handleRpcRequest(msg);
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(response));
            }
          }
        } catch (err) {
          console.warn('[AGY Bridge WS] Erro ao processar mensagem:', err);
        }
      });

      socket.addEventListener('close', async () => {
        clearTimeout(timeout);
        if (ws === socket) ws = null;
        if (!settled) {
          finish(false);
        } else {
          await setConnected(false, 'disconnected', manualDisconnect ? undefined : 'Conexao WebSocket encerrada.');
          if (!manualDisconnect) {
            chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
          }
        }
      });

      socket.addEventListener('error', () => {
        clearTimeout(timeout);
        finish(false);
      });
    } catch {
      resolve(false);
    }
  });
}

async function connectNativeHost(nativeHostName: string): Promise<boolean> {
  try {
    const port = chrome.runtime.connectNative(nativeHostName);
    nativePort = port;

    port.onMessage.addListener(async (message: RpcRequest) => {
      if (!message?.type) return;
      const response = await handleRpcRequest(message);
      try {
        port.postMessage(response);
      } catch {
        // ignore
      }
    });

    port.onDisconnect.addListener(async () => {
      const errMsg = chrome.runtime.lastError?.message || 'Native host desconectado.';
      if (nativePort === port) nativePort = null;
      await setConnected(false, 'disconnected', errMsg);
    });

    await setConnected(true, 'native', undefined);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await setConnected(false, 'disconnected', message);
    return false;
  }
}

export async function connectBridge(): Promise<void> {
  manualDisconnect = false;
  const settings = await getSettings();
  if (!settings.bridge.enabled) {
    await disconnectBridge();
    return;
  }

  if (ws && ws.readyState === WebSocket.OPEN) return;
  if (nativePort) return;

  const { transport, wsUrl, pairingToken, nativeHostName } = settings.bridge;

  if (transport === 'websocket' || transport === 'hybrid') {
    const wsOk = await connectWebSocket(wsUrl, pairingToken);
    if (wsOk) return;
  }

  if (transport === 'native' || transport === 'hybrid') {
    const nativeOk = await connectNativeHost(nativeHostName);
    if (nativeOk) return;
  }

  await setConnected(
    false,
    'disconnected',
    'Daemon MCP local offline. Inicie o servidor MCP ou verifique o token.'
  );
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
}

export async function disconnectBridge(): Promise<void> {
  manualDisconnect = true;
  await chrome.alarms.clear(RECONNECT_ALARM);

  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }

  if (nativePort) {
    try {
      nativePort.disconnect();
    } catch {
      // ignore
    }
    nativePort = null;
  }

  await setConnected(false, 'disconnected', undefined);
}

export function isReconnectAlarm(name: string): boolean {
  return name === RECONNECT_ALARM;
}
