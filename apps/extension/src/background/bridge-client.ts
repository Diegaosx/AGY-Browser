import type { CloudNoticePayload, RpcRequest, RpcResponse } from '@agy-browser/shared';
import { getSettings, saveSettings, updateSessionState } from './storage.js';
import {
  executeTool,
  focusTabInBrowser,
  resolvePendingApproval,
  setActionWarningBadge,
  setCloudNoticeEmitter
} from './tool-executor.js';

const RECONNECT_ALARM = 'agy-bridge-reconnect';
const CLOUD_RECONNECT_ALARM = 'agy-cloud-tunnel-reconnect';

let ws: WebSocket | null = null;
let nativePort: chrome.runtime.Port | null = null;
let manualDisconnect = false;

let cloudWs: WebSocket | null = null;
let cloudConnectingPromise: Promise<boolean> | null = null;
let cloudHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
let cloudManualDisconnect = false;
let cloudAuthRejected = false;

function notifySidePanelSession(state: unknown): void {
  try {
    chrome.runtime.sendMessage({ type: 'SESSION_UPDATED', payload: state }).catch(() => {});
  } catch {
    // Side panel pode nao estar aberto.
  }
}

async function handleRpcRequest(
  req: RpcRequest,
  source: 'mcp' | 'cloud' = 'mcp'
): Promise<RpcResponse> {
  if (req.type === 'ping') {
    return { id: req.id, ok: true, result: { pong: Date.now() } };
  }

  if (req.type === 'tool_call' && req.tool) {
    try {
      const result = await executeTool(req.tool, req.args || {}, source);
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

async function setCloudState(cloudConnected: boolean, cloudError?: string): Promise<void> {
  const next = await updateSessionState({
    cloudConnected,
    cloudError
  });
  notifySidePanelSession(next);
}

function buildCloudWsUrl(rawBaseUrl: string): string {
  const trimmed = (rawBaseUrl || '').trim() || 'https://app.hubagy.com';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  const wsProto = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
  return `${wsProto}//${parsed.host}/ws`;
}

function stopCloudHeartbeat(): void {
  if (cloudHeartbeatTimer) {
    clearInterval(cloudHeartbeatTimer);
    cloudHeartbeatTimer = null;
  }
}

function openCloudSocket(
  cloudWsUrl: string,
  apiToken: string,
  deviceId = '',
  deviceAlias = ''
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const socket = new WebSocket(cloudWsUrl);
      let settled = false;
      const version = chrome.runtime.getManifest().version || '0.6.12';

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
      }, 6000);

      socket.addEventListener('open', () => {
        cloudWs = socket;
        const handshake: RpcRequest = {
          id: crypto.randomUUID(),
          type: 'handshake',
          token: apiToken,
          clientName: 'agy-browser-extension',
          deviceId: deviceId || undefined,
          deviceAlias: deviceAlias || undefined,
          version
        };
        socket.send(JSON.stringify(handshake));
      });

      socket.addEventListener('message', async (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as RpcRequest & {
            ok?: boolean;
            error?: string;
            primaryDeviceId?: string | null;
            primaryDeviceAlias?: string | null;
            user?: { id?: string; name?: string; role?: string };
          };
          if (!msg || !msg.type) return;

          if (msg.type === 'handshake') {
            clearTimeout(timeout);
            if (msg.ok) {
              cloudAuthRejected = false;
              setCloudNoticeEmitter((notice) => {
                if (socket.readyState === WebSocket.OPEN) {
                  try {
                    socket.send(JSON.stringify(notice));
                  } catch {
                    // ignore
                  }
                }
              });
              const resolvedUserName = String(msg.user?.name || '').trim();
              if (resolvedUserName) {
                const curSettings = await getSettings();
                if (curSettings.painelAgy.userName !== resolvedUserName) {
                  const nextSettings = await saveSettings({
                    painelAgy: {
                      ...curSettings.painelAgy,
                      userName: resolvedUserName
                    }
                  });
                  try {
                    chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', payload: nextSettings }).catch(() => {});
                  } catch {
                    // Side panel pode estar fechado.
                  }
                }
              }
              const nextSess = await updateSessionState({
                cloudConnected: true,
                cloudError: undefined,
                userName: resolvedUserName || undefined,
                deviceId: deviceId || undefined,
                deviceAlias: deviceAlias || undefined,
                primaryDeviceId: msg.primaryDeviceId ?? null,
                primaryDeviceAlias: msg.primaryDeviceAlias ?? null
              });
              notifySidePanelSession(nextSess);
              stopCloudHeartbeat();
              cloudHeartbeatTimer = setInterval(() => {
                if (cloudWs && cloudWs.readyState === WebSocket.OPEN) {
                  try {
                    cloudWs.send(JSON.stringify({ type: 'ping' }));
                  } catch {
                    // ignore
                  }
                }
              }, 20000);
              chrome.alarms.create(CLOUD_RECONNECT_ALARM, { periodInMinutes: 0.5 });
              finish(true);
            } else {
              cloudAuthRejected = true;
              await setCloudState(false, msg.error || 'Token recusado no tunel.');
              try {
                socket.close();
              } catch {
                // ignore
              }
              finish(false);
            }
            return;
          }

          if (msg.type === 'ping') {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify(
                  msg.id ? { id: msg.id, type: 'pong', ok: true, result: { pong: Date.now() } } : { type: 'pong' }
                )
              );
            }
            return;
          }

          if (msg.type === 'pong') {
            return;
          }

          if (msg.type === 'tool_call') {
            const response = await handleRpcRequest(msg, 'cloud');
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(response));
            }
            return;
          }

          if (msg.type === 'focus_tab') {
            try {
              const focusRes = await focusTabInBrowser(msg.tabId, msg.url);
              const next = await updateSessionState({ cloudNotice: null });
              notifySidePanelSession(next);
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ id: msg.id, ok: true, result: focusRes }));
              }
            } catch (focusErr) {
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(
                  JSON.stringify({
                    id: msg.id,
                    ok: false,
                    error: focusErr instanceof Error ? focusErr.message : String(focusErr)
                  })
                );
              }
            }
            return;
          }

          if (msg.type === 'resolve_approval' && msg.approvalId && msg.decision) {
            resolvePendingApproval(msg.approvalId, msg.decision);
            return;
          }

          if (msg.type === 'device_preference_updated') {
            const next = await updateSessionState({
              primaryDeviceId: msg.primaryDeviceId ?? null,
              primaryDeviceAlias: msg.primaryDeviceAlias ?? null
            });
            notifySidePanelSession(next);
            return;
          }

          if (msg.type === 'cloud_notice') {
            const notice: CloudNoticePayload = {
              level: msg.level || 'human_checkpoint',
              actionType: msg.actionType,
              title: msg.title || 'Acao solicitada no navegador',
              description: msg.description || 'Verifique a aba aberta no navegador para dar continuidade.',
              url: msg.url,
              tabId: msg.tabId,
              createdAt: Date.now()
            };
            setActionWarningBadge(true);
            const next = await updateSessionState({ cloudNotice: notice });
            notifySidePanelSession(next);
            // Puxa o foco apenas quando o usuario precisa intervir manualmente (login, CAPTCHA, aprovacao).
            if (notice.level === 'human_checkpoint' || notice.level === 'approval_required') {
              void focusTabInBrowser(notice.tabId, notice.url).catch(() => {});
            }
            try {
              chrome.runtime.sendMessage({ type: 'CLOUD_NOTICE_UPDATED', payload: notice }).catch(() => {});
            } catch {
              // Side panel pode estar fechado.
            }
          }
        } catch (err) {
          console.warn('[AGY Cloud Tunnel] Erro ao processar mensagem:', err);
        }
      });

      socket.addEventListener('close', async () => {
        clearTimeout(timeout);
        if (cloudWs === socket) {
          setCloudNoticeEmitter(null);
          cloudWs = null;
          stopCloudHeartbeat();
        }
        if (!settled) {
          finish(false);
        } else if (!cloudManualDisconnect && !cloudAuthRejected) {
          await setCloudState(false, 'Reconectando ao servidor...');
          chrome.alarms.create(CLOUD_RECONNECT_ALARM, { periodInMinutes: 0.5 });
          setTimeout(() => {
            if (!cloudWs && !cloudManualDisconnect && !cloudAuthRejected) {
              void connectCloudTunnel();
            }
          }, 1500);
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

export async function connectCloudTunnel(forceReconnect = false): Promise<boolean> {
  if (cloudConnectingPromise && !forceReconnect) {
    return cloudConnectingPromise;
  }

  cloudConnectingPromise = (async () => {
    cloudManualDisconnect = false;
    const settings = await getSettings();
    const token = (settings.painelAgy.apiToken || '').trim();

    if (!token) {
      await disconnectCloudTunnel();
      return false;
    }

    if (forceReconnect && cloudWs) {
      cloudAuthRejected = false;
      try {
        cloudWs.close();
      } catch {
        // ignore
      }
      cloudWs = null;
      stopCloudHeartbeat();
    }

    if (cloudWs && cloudWs.readyState === WebSocket.OPEN) {
      return true;
    }

    try {
      const wsUrl = buildCloudWsUrl(settings.painelAgy.baseUrl);
      const ok = await openCloudSocket(
        wsUrl,
        token,
        settings.painelAgy.deviceId || '',
        settings.painelAgy.deviceAlias || ''
      );
      if (!ok && !cloudAuthRejected) {
        await setCloudState(false, 'Aguardando reconexao com o servidor...');
        chrome.alarms.create(CLOUD_RECONNECT_ALARM, { periodInMinutes: 0.5 });
      }
      return ok;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await setCloudState(false, message);
      return false;
    }
  })().finally(() => {
    cloudConnectingPromise = null;
  });

  return cloudConnectingPromise;
}

export function sendCloudDeviceUpdate(opts: {
  deviceId?: string;
  deviceAlias?: string;
  setPrimary?: boolean;
  clearPrimary?: boolean;
}): boolean {
  if (!cloudWs || cloudWs.readyState !== WebSocket.OPEN) return false;
  try {
    const payload: RpcRequest = {
      id: crypto.randomUUID(),
      type: 'device_update',
      deviceId: opts.deviceId,
      deviceAlias: opts.deviceAlias,
      setPrimary: opts.setPrimary,
      clearPrimary: opts.clearPrimary
    };
    cloudWs.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export async function disconnectCloudTunnel(): Promise<void> {
  cloudManualDisconnect = true;
  cloudAuthRejected = false;
  stopCloudHeartbeat();
  await chrome.alarms.clear(CLOUD_RECONNECT_ALARM);

  if (cloudWs) {
    try {
      cloudWs.close();
    } catch {
      // ignore
    }
    cloudWs = null;
  }
  await setCloudState(false, undefined);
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
            const response = await handleRpcRequest(msg, 'mcp');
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
      const response = await handleRpcRequest(message, 'mcp');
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

export async function connectBridge(explicit = false): Promise<void> {
  manualDisconnect = false;
  const settings = await getSettings();
  if (!settings.bridge.enabled && !explicit) {
    await chrome.alarms.clear(RECONNECT_ALARM);
    return;
  }

  if (ws && ws.readyState === WebSocket.OPEN) return;
  if (nativePort) return;

  const { transport, wsUrl, pairingToken, nativeHostName } = settings.bridge;
  const hasPairingToken = Boolean(pairingToken && pairingToken.trim());

  // Sem token de pareamento configurado, o daemon WebSocket local nunca aceita conexao;
  // evitar tentativas cegas previne spam de ERR_CONNECTION_REFUSED no console do DevTools.
  if ((transport === 'websocket' || transport === 'hybrid') && hasPairingToken) {
    const wsOk = await connectWebSocket(wsUrl, pairingToken.trim());
    if (wsOk) return;
  }

  if (transport === 'native' || transport === 'hybrid') {
    if (transport === 'native' || hasPairingToken || explicit) {
      const nativeOk = await connectNativeHost(nativeHostName);
      if (nativeOk) return;
    }
  }

  if (!hasPairingToken && transport !== 'native') {
    await chrome.alarms.clear(RECONNECT_ALARM);
    await setConnected(
      false,
      'disconnected',
      explicit
        ? 'Informe o Token de Pareamento local na aba Ponte MCP antes de conectar via WebSocket.'
        : undefined
    );
    return;
  }

  await setConnected(
    false,
    'disconnected',
    'Daemon MCP local offline. Inicie o servidor MCP ou verifique o token.'
  );
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 2 });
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

export function isCloudReconnectAlarm(name: string): boolean {
  return name === CLOUD_RECONNECT_ALARM;
}
