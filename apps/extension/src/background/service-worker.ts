import {
  PROTECTED_PROTOCOLS,
  isHardBlockedHost,
  matchDomainPattern,
  parseUrlTarget,
  validateSafeWebUrl,
  type ExtensionSettings
} from '@agy-browser/shared';
import {
  connectBridge,
  connectCloudTunnel,
  disconnectBridge,
  isCloudReconnectAlarm,
  isReconnectAlarm,
  sendCloudDeviceUpdate
} from './bridge-client.js';
import { detachDebugger, markDebuggerDetached } from './cdp-manager.js';
import { getSessionState, getSettings, saveSettings, updateSessionState } from './storage.js';
import {
  acquireTabIntoAgentGroup,
  executeTool,
  focusTabInBrowser,
  getAgentGroupStatus,
  manageAgentGroup,
  pinWorkingTab,
  prepareTurnTab,
  rejectAllPendingApprovals,
  releaseTabState,
  resetConversationTabBinding,
  resolvePendingApproval,
  setActionWarningBadge
} from './tool-executor.js';

const OAUTH_PENDING_KEY = 'agy_oauth_pending_v1';
const CLIENT_PAINEL_ORIGIN = 'https://app.hubagy.com';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function generatePkcePair(): Promise<{ verifier: string; challenge: string; state: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = toBase64Url(verifierBytes);

  const stateBytes = new Uint8Array(24);
  crypto.getRandomValues(stateBytes);
  const state = toBase64Url(stateBytes);

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = toBase64Url(new Uint8Array(digest));
  return { verifier, challenge, state };
}

async function resolveOAuthBaseUrl(customOrigin?: string): Promise<string> {
  if (customOrigin && /^https?:\/\//i.test(customOrigin.trim())) {
    return customOrigin.trim().replace(/\/+$/, '');
  }
  return CLIENT_PAINEL_ORIGIN;
}

// Abre o Side Panel automaticamente ao clicar no icone da extensao.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((err) => {
  console.warn('[AGY Browser] Falha ao configurar sidePanel:', err);
});

chrome.runtime.onInstalled.addListener(async () => {
  await getSettings();
  await Promise.all([connectBridge(), connectCloudTunnel()]);
});

chrome.runtime.onStartup.addListener(async () => {
  await Promise.all([connectBridge(), connectCloudTunnel()]);
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (isReconnectAlarm(alarm.name)) {
    await connectBridge();
  }
  if (isCloudReconnectAlarm(alarm.name)) {
    await connectCloudTunnel();
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) {
    markDebuggerDetached(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  markDebuggerDetached(tabId);
  releaseTabState(tabId);
});

chrome.tabGroups?.onRemoved?.addListener((group) => {
  void (async () => {
    const session = await getSessionState();
    if (session.tabGroupId === group.id) {
      const next = await updateSessionState({ tabGroupId: null, workingTabId: null });
      chrome.runtime.sendMessage({ type: 'SESSION_UPDATED', payload: next }).catch(() => {});
    }
  })();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'GET_STATE': {
        const [settings, session] = await Promise.all([getSettings(), getSessionState()]);
        if (settings.painelAgy.apiToken.trim() && !session.cloudConnected) {
          void connectCloudTunnel();
        }
        sendResponse({ ok: true, data: { settings, session } });
        break;
      }

      case 'SAVE_SETTINGS': {
        const next = await saveSettings(message.payload as Partial<ExtensionSettings>);
        if (message.payload?.painelAgy) {
          const prevSession = await getSessionState();
          const tokenOrUrlChanged =
            message.payload.painelAgy.apiToken !== undefined ||
            message.payload.painelAgy.baseUrl !== undefined;
          if (tokenOrUrlChanged || !prevSession.cloudConnected) {
            await connectCloudTunnel(true);
          } else if (message.payload.painelAgy.deviceAlias !== undefined) {
            sendCloudDeviceUpdate({
              deviceId: next.painelAgy.deviceId,
              deviceAlias: next.painelAgy.deviceAlias
            });
            await updateSessionState({ deviceAlias: next.painelAgy.deviceAlias });
          }
        }
        sendResponse({ ok: true, data: next });
        break;
      }

      case 'SET_PRIMARY_BROWSER': {
        const cur = await getSettings();
        const clear = Boolean(message.clear);
        const aliasInput =
          typeof message.deviceAlias === 'string' && message.deviceAlias.trim()
            ? message.deviceAlias.trim().slice(0, 60)
            : cur.painelAgy.deviceAlias || '';
        const updatedSettings =
          aliasInput && aliasInput !== cur.painelAgy.deviceAlias
            ? await saveSettings({
                painelAgy: { ...cur.painelAgy, deviceAlias: aliasInput }
              })
            : cur;

        const targetDeviceId = clear ? null : updatedSettings.painelAgy.deviceId || null;
        const targetAlias = clear ? null : updatedSettings.painelAgy.deviceAlias || null;
        const cleanBaseUrl = (updatedSettings.painelAgy.baseUrl || CLIENT_PAINEL_ORIGIN)
          .trim()
          .replace(/\/+$/, '');
        const token = (updatedSettings.painelAgy.apiToken || '').trim();

        let confirmedPrimaryId: string | null = targetDeviceId;
        let confirmedPrimaryAlias: string | null = targetAlias;

        if (token) {
          const resp = await fetch(`${cleanBaseUrl}/api/v1/extension/primary`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
              'x-api-key': token
            },
            body: JSON.stringify({
              deviceId: updatedSettings.painelAgy.deviceId,
              deviceAlias: updatedSettings.painelAgy.deviceAlias,
              clear
            })
          });
          const data = (await resp.json().catch(() => ({}))) as {
            ok?: boolean;
            error?: string;
            primaryDeviceId?: string | null;
            primaryDeviceAlias?: string | null;
          };
          if (!resp.ok || data.ok === false) {
            throw new Error(data.error || `Falha ao definir navegador principal (${resp.status}).`);
          }
          confirmedPrimaryId = data.primaryDeviceId ?? targetDeviceId;
          confirmedPrimaryAlias = data.primaryDeviceAlias ?? targetAlias;
        } else {
          sendCloudDeviceUpdate({
            deviceId: updatedSettings.painelAgy.deviceId,
            deviceAlias: updatedSettings.painelAgy.deviceAlias,
            setPrimary: !clear,
            clearPrimary: clear
          });
        }

        const nextSession = await updateSessionState({
          deviceId: updatedSettings.painelAgy.deviceId,
          deviceAlias: updatedSettings.painelAgy.deviceAlias,
          primaryDeviceId: confirmedPrimaryId,
          primaryDeviceAlias: confirmedPrimaryAlias
        });
        chrome.runtime.sendMessage({ type: 'SESSION_UPDATED', payload: nextSession }).catch(() => {});
        sendResponse({ ok: true, data: { settings: updatedSettings, session: nextSession } });
        break;
      }

      case 'CONNECT_BRIDGE': {
        const currentBridgeSettings = await getSettings();
        if (!currentBridgeSettings.bridge.enabled) {
          await saveSettings({
            bridge: { ...currentBridgeSettings.bridge, enabled: true }
          });
        }
        await connectBridge(true);
        const session = await getSessionState();
        sendResponse({ ok: true, data: session });
        break;
      }

      case 'DISCONNECT_BRIDGE': {
        const currentBridgeSettings = await getSettings();
        if (currentBridgeSettings.bridge.enabled) {
          await saveSettings({
            bridge: { ...currentBridgeSettings.bridge, enabled: false }
          });
        }
        await disconnectBridge();
        const session = await getSessionState();
        sendResponse({ ok: true, data: session });
        break;
      }

      case 'RUN_TOOL': {
        const result = await executeTool(
          String(message.tool || ''),
          (message.args || {}) as Record<string, unknown>,
          'sidepanel'
        );
        sendResponse({ ok: true, data: result });
        break;
      }

      case 'RESOLVE_APPROVAL': {
        const resolved = resolvePendingApproval(
          String(message.approvalId || ''),
          message.decision as 'approve_once' | 'allow_domain' | 'deny'
        );
        sendResponse({ ok: true, data: { resolved } });
        break;
      }

      case 'FOCUS_TAB': {
        const focusResult = await focusTabInBrowser(
          typeof message.tabId === 'number' ? message.tabId : undefined,
          typeof message.url === 'string' ? message.url : undefined
        );
        const session = await updateSessionState({ cloudNotice: null });
        chrome.runtime.sendMessage({ type: 'SESSION_UPDATED', payload: session }).catch(() => {});
        sendResponse({ ok: true, data: focusResult });
        break;
      }

      case 'GET_GROUP_STATUS': {
        const status = await getAgentGroupStatus();
        sendResponse({ ok: true, data: status });
        break;
      }

      case 'PREPARE_TURN_TAB': {
        const prep = await prepareTurnTab({
          sourceTabId: typeof message.sourceTabId === 'number' ? message.sourceTabId : undefined,
          promptText: String(message.promptText || ''),
          shareActiveTab: message.shareActiveTab !== false,
          forceStrategy:
            message.forceStrategy === 'clone' || message.forceStrategy === 'adopt'
              ? message.forceStrategy
              : undefined
        });
        sendResponse({ ok: true, data: prep });
        break;
      }

      case 'ACQUIRE_TAB_TO_GROUP': {
        const targetId =
          typeof message.tabId === 'number'
            ? message.tabId
            : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
        if (targetId === undefined) {
          throw new Error('Nenhuma aba ativa disponivel para adicionar ao grupo HubAgy.');
        }
        const acquired = await acquireTabIntoAgentGroup(targetId, {
          forceStrategy:
            message.forceStrategy === 'clone' || message.forceStrategy === 'adopt'
              ? message.forceStrategy
              : undefined,
          active: message.active === true
        });
        const status = await getAgentGroupStatus();
        sendResponse({ ok: true, data: { acquired, groupStatus: status } });
        break;
      }

      case 'SET_WORKING_TAB': {
        const tabId = Number(message.tabId);
        if (!Number.isFinite(tabId)) {
          throw new Error('tabId invalido.');
        }
        const status = await pinWorkingTab(tabId);
        sendResponse({ ok: true, data: status });
        break;
      }

      case 'MANAGE_AGENT_GROUP': {
        const action = message.action === 'close_agent_tabs' ? 'close_agent_tabs' : 'ungroup';
        const outcome = await manageAgentGroup(action);
        sendResponse({ ok: true, data: outcome });
        break;
      }

      case 'RESET_CONVERSATION_TAB_BINDING': {
        resetConversationTabBinding();
        sendResponse({ ok: true });
        break;
      }

      case 'DISMISS_CLOUD_NOTICE': {
        setActionWarningBadge(false);
        const session = await updateSessionState({ cloudNotice: null });
        chrome.runtime.sendMessage({ type: 'SESSION_UPDATED', payload: session }).catch(() => {});
        sendResponse({ ok: true, data: session });
        break;
      }

      case 'START_OAUTH': {
        const baseUrl = await resolveOAuthBaseUrl(typeof message.baseUrl === 'string' ? message.baseUrl : undefined);
        const { verifier, challenge, state } = await generatePkcePair();
        const redirectUri = chrome.runtime.getURL('oauth_callback.html');

        await chrome.storage.session.set({
          [OAUTH_PENDING_KEY]: {
            state,
            codeVerifier: verifier,
            baseUrl,
            createdAt: Date.now()
          }
        });

        const authUrl = new URL(`${baseUrl}/oauth/extension`);
        authUrl.searchParams.set('client_id', 'agy-browser-extension');
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('code_challenge', challenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');

        const tab = await chrome.tabs.create({ url: authUrl.toString(), active: true });
        if (tab.windowId !== undefined) {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }
        sendResponse({ ok: true, data: { authUrl: authUrl.toString(), tabId: tab.id } });
        break;
      }

      case 'COMPLETE_OAUTH': {
        const code = String(message.code || '').trim();
        const state = String(message.state || '').trim();
        const storedWrap = await chrome.storage.session.get(OAUTH_PENDING_KEY);
        const pending = storedWrap[OAUTH_PENDING_KEY] as
          | { state: string; codeVerifier: string; baseUrl: string; createdAt: number }
          | undefined;
        await chrome.storage.session.remove(OAUTH_PENDING_KEY);

        if (!pending || pending.state !== state) {
          throw new Error('Sessao OAuth invalida ou expirada. Inicie o login novamente pela extensao.');
        }
        if (Date.now() - pending.createdAt > 10 * 60 * 1000) {
          throw new Error('Tempo limite de autenticacao excedido. Tente novamente.');
        }

        const redirectUri = chrome.runtime.getURL('oauth_callback.html');
        const tokenRes = await fetch(`${pending.baseUrl}/api/v1/extension/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            redirect_uri: redirectUri,
            code_verifier: pending.codeVerifier
          })
        });
        const tokenData = (await tokenRes.json().catch(() => ({}))) as {
          ok?: boolean;
          access_token?: string;
          error?: string;
          user?: { id?: string; name?: string; email?: string; role?: string };
        };
        if (!tokenRes.ok || !tokenData.ok || !tokenData.access_token) {
          throw new Error(tokenData.error || `Falha ao validar autorizacao (${tokenRes.status}).`);
        }

        const curSettings = await getSettings();
        const updatedSettings = await saveSettings({
          painelAgy: {
            ...curSettings.painelAgy,
            baseUrl: pending.baseUrl,
            apiToken: tokenData.access_token,
            userName: String(tokenData.user?.name || curSettings.painelAgy.userName || '').trim()
          }
        });
        await connectCloudTunnel(true);
        chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', payload: updatedSettings }).catch(() => {});
        sendResponse({ ok: true, data: { user: tokenData.user, baseUrl: pending.baseUrl } });
        break;
      }

      case 'DISCONNECT_CLOUD_ACCOUNT': {
        const curSettings = await getSettings();
        const updatedSettings = await saveSettings({
          painelAgy: {
            ...curSettings.painelAgy,
            apiToken: '',
            userName: ''
          }
        });
        await connectCloudTunnel(true);
        chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED', payload: updatedSettings }).catch(() => {});
        sendResponse({ ok: true, data: updatedSettings });
        break;
      }

      case 'EMERGENCY_STOP': {
        rejectAllPendingApprovals();
        const tabs = await chrome.tabs.query({});
        await Promise.all(
          tabs
            .filter((t) => t.id !== undefined)
            .map((t) => detachDebugger(t.id!))
        );
        const session = await updateSessionState({
          agentRunning: false,
          pendingApproval: null
        });
        sendResponse({ ok: true, data: session });
        break;
      }

      case 'SET_AGENT_RUNNING': {
        const session = await updateSessionState({ agentRunning: Boolean(message.running) });
        sendResponse({ ok: true, data: session });
        break;
      }

      case 'CLEAR_AUDIT': {
        const session = await updateSessionState({ auditLog: [] });
        sendResponse({ ok: true, data: session });
        break;
      }

      case 'LIST_SHAREABLE_TABS': {
        const settings = await getSettings();
        const tabs = await chrome.tabs.query({ currentWindow: true });
        const safeTabs = tabs
          .filter((t) => {
            if (!t.id || !t.url) return false;
            const { protocol, hostname } = parseUrlTarget(t.url);
            if (protocol && PROTECTED_PROTOCOLS.includes(protocol)) return false;
            if (hostname && isHardBlockedHost(hostname)) return false;
            return !settings.policy.rules.some(
              (r) => r.action === 'block' && matchDomainPattern(hostname, r.pattern)
            );
          })
          .map((t) => ({
            id: t.id!,
            title: t.title || t.url || 'Aba sem titulo',
            url: t.url || '',
            favIconUrl: t.favIconUrl || '',
            active: t.active
          }));
        sendResponse({ ok: true, data: safeTabs });
        break;
      }

      case 'START_REGION_SELECT': {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!active?.id || !active.url) {
          throw new Error('Nenhuma aba web ativa disponivel para selecao na tela.');
        }
        const check = validateSafeWebUrl(active.url);
        if (!check.allowed) {
          throw new Error(check.reason || 'Aba protegida nao pode ser capturada.');
        }
        try {
          const ping = await chrome.tabs.sendMessage(active.id, { type: 'PING' });
          if (!ping?.ok) throw new Error('no ping');
        } catch {
          await chrome.scripting.executeScript({ target: { tabId: active.id }, files: ['content.js'] });
        }
        await chrome.tabs.sendMessage(active.id, { type: 'START_REGION_SELECT' });
        sendResponse({ ok: true, data: { tabId: active.id } });
        break;
      }

      case 'REGION_SELECTED': {
        let fullScreenshotDataUrl = '';
        try {
          const windowId = _sender.tab?.windowId;
          fullScreenshotDataUrl = await chrome.tabs.captureVisibleTab(windowId as number, { format: 'png' });
        } catch {
          fullScreenshotDataUrl = '';
        }
        chrome.runtime
          .sendMessage({
            type: 'REGION_CAPTURED',
            payload: {
              ...(message.payload as Record<string, unknown>),
              fullScreenshotDataUrl
            }
          })
          .catch(() => {});
        sendResponse({ ok: true });
        break;
      }

      case 'REGION_CANCELLED': {
        chrome.runtime.sendMessage({ type: 'REGION_CANCELLED' }).catch(() => {});
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: `Mensagem desconhecida: ${String(message?.type)}` });
        break;
    }
  })().catch((err) => {
    sendResponse({
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    });
  });

  return true;
});
