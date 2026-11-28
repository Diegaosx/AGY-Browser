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
  isReconnectAlarm
} from './bridge-client.js';
import { detachDebugger, markDebuggerDetached } from './cdp-manager.js';
import { getSessionState, getSettings, saveSettings, updateSessionState } from './storage.js';
import {
  executeTool,
  focusTabInBrowser,
  rejectAllPendingApprovals,
  releaseTabState,
  resolvePendingApproval,
  setActionWarningBadge
} from './tool-executor.js';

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
          await connectCloudTunnel(true);
        }
        sendResponse({ ok: true, data: next });
        break;
      }

      case 'CONNECT_BRIDGE': {
        await connectBridge();
        const session = await getSessionState();
        sendResponse({ ok: true, data: session });
        break;
      }

      case 'DISCONNECT_BRIDGE': {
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

      case 'DISMISS_CLOUD_NOTICE': {
        setActionWarningBadge(false);
        const session = await updateSessionState({ cloudNotice: null });
        chrome.runtime.sendMessage({ type: 'SESSION_UPDATED', payload: session }).catch(() => {});
        sendResponse({ ok: true, data: session });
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
