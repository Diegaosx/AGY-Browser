import type { ExtensionSettings } from '@agy-browser/shared';
import { connectBridge, disconnectBridge, isReconnectAlarm } from './bridge-client.js';
import { detachDebugger, markDebuggerDetached } from './cdp-manager.js';
import { getSessionState, getSettings, saveSettings, updateSessionState } from './storage.js';
import { executeTool, rejectAllPendingApprovals, resolvePendingApproval } from './tool-executor.js';

// Abre o Side Panel automaticamente ao clicar no icone da extensao.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((err) => {
  console.warn('[AGY Browser] Falha ao configurar sidePanel:', err);
});

chrome.runtime.onInstalled.addListener(async () => {
  await getSettings();
  await connectBridge();
});

chrome.runtime.onStartup.addListener(async () => {
  await connectBridge();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (isReconnectAlarm(alarm.name)) {
    await connectBridge();
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) {
    markDebuggerDetached(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  markDebuggerDetached(tabId);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'GET_STATE': {
        const [settings, session] = await Promise.all([getSettings(), getSessionState()]);
        sendResponse({ ok: true, data: { settings, session } });
        break;
      }

      case 'SAVE_SETTINGS': {
        const next = await saveSettings(message.payload as Partial<ExtensionSettings>);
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
