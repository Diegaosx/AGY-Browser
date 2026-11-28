import {
  PROTECTED_PROTOCOLS,
  evaluateElementActionSafety,
  evaluateToolPermission,
  isHardBlockedHost,
  matchDomainPattern,
  parseUrlTarget,
  validateSafeWebUrl,
  type AuditEntry,
  type ElementActionContext,
  type PendingApproval
} from '@agy-browser/shared';
import { captureTabScreenshot, runComputerAction, type ComputerActionParams } from './cdp-manager.js';
import { appendAuditEntry, getSessionState, getSettings, saveSettings, updateSessionState } from './storage.js';

type ApprovalDecision = 'approve_once' | 'allow_domain' | 'deny';

const pendingResolvers = new Map<string, (decision: ApprovalDecision) => void>();

export function resolvePendingApproval(approvalId: string, decision: ApprovalDecision): boolean {
  const resolver = pendingResolvers.get(approvalId);
  if (!resolver) return false;
  pendingResolvers.delete(approvalId);
  resolver(decision);
  return true;
}

export function rejectAllPendingApprovals(): void {
  for (const [id, resolver] of pendingResolvers.entries()) {
    pendingResolvers.delete(id);
    resolver('deny');
  }
}

function notifySidePanel(type: string, payload?: unknown): void {
  try {
    chrome.runtime.sendMessage({ type, payload }).catch(() => {});
  } catch {
    // Side panel pode estar fechado.
  }
}

async function resolveTargetTab(tabId?: unknown): Promise<chrome.tabs.Tab> {
  if (typeof tabId === 'number' && Number.isFinite(tabId)) {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active?.id !== undefined) {
        throw new Error(
          `Aba ${tabId} nao existe mais. A aba ativa atual e tabId=${active.id} (${active.title || 'sem titulo'} - ${active.url || ''}). Repita usando este tabId.`
        );
      }
      throw new Error(`Aba ${tabId} nao existe mais.`);
    }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!active || active.id === undefined) {
    throw new Error('Nenhuma aba ativa encontrada na janela atual.');
  }
  return active;
}

async function ensureContentScript(tabId: number): Promise<void> {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    if (ping?.ok) return;
  } catch {
    // Content script ainda nao carregado nesta aba.
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js']
  });
}

async function sendToTab<T = unknown>(tabId: number, message: Record<string, unknown>): Promise<T> {
  await ensureContentScript(tabId);
  const response = await chrome.tabs.sendMessage(tabId, message);
  if (!response?.ok) {
    throw new Error(response?.error || 'Erro ao executar comando no content script.');
  }
  return response.data as T;
}

async function waitForTabLoad(tabId: number, timeoutMs = 15000): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  if (tab.status === 'complete') return;

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, timeoutMs);

    const listener = (updatedId: number, info: chrome.tabs.TabChangeInfo) => {
      if (updatedId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function ensureAgentTabGroup(tabId: number): Promise<number | null> {
  try {
    const session = await getSessionState();
    let groupId = session.tabGroupId;
    if (groupId !== null) {
      try {
        await chrome.tabGroups.get(groupId);
        await chrome.tabs.group({ tabIds: [tabId], groupId });
        return groupId;
      } catch {
        groupId = null;
      }
    }

    const createdGroupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(createdGroupId, {
      title: 'AGY Browser',
      color: 'blue'
    });
    await updateSessionState({ tabGroupId: createdGroupId });
    return createdGroupId;
  } catch {
    return null;
  }
}

async function requestApproval(approval: PendingApproval): Promise<ApprovalDecision> {
  await updateSessionState({ pendingApproval: approval });
  notifySidePanel('PENDING_APPROVAL_UPDATED', approval);

  return await new Promise<ApprovalDecision>((resolve) => {
    const timer = setTimeout(() => {
      if (pendingResolvers.has(approval.id)) {
        pendingResolvers.delete(approval.id);
        resolve('deny');
      }
    }, 120000);

    pendingResolvers.set(approval.id, (decision) => {
      clearTimeout(timer);
      resolve(decision);
    });
  }).finally(async () => {
    const current = await getSessionState();
    if (current.pendingApproval?.id === approval.id) {
      await updateSessionState({ pendingApproval: null });
      notifySidePanel('PENDING_APPROVAL_UPDATED', null);
    }
  });
}

const MAX_CALLS_PER_MINUTE = 30;
const recentCallTimestamps: number[] = [];

function checkRateLimit(): void {
  const now = Date.now();
  while (recentCallTimestamps.length > 0 && now - recentCallTimestamps[0] > 60000) {
    recentCallTimestamps.shift();
  }
  if (recentCallTimestamps.length >= MAX_CALLS_PER_MINUTE) {
    throw new Error('Limite de seguranca atingido (30 acoes por minuto). Aguarde alguns segundos.');
  }
  recentCallTimestamps.push(now);
}

export async function executeTool(
  toolName: string,
  rawArgs: Record<string, unknown> = {},
  source: 'sidepanel' | 'mcp' = 'sidepanel'
): Promise<unknown> {
  const startedAt = Date.now();
  checkRateLimit();
  const settings = await getSettings();

  let targetUrl = typeof rawArgs.url === 'string' ? rawArgs.url : undefined;
  let targetTab: chrome.tabs.Tab | undefined;

  if (toolName !== 'tabs_context' && toolName !== 'tabs_create') {
    targetTab = await resolveTargetTab(rawArgs.tabId);
    if (!targetUrl) {
      targetUrl = targetTab.url;
    }
  }

  const evaluation = evaluateToolPermission(toolName, targetUrl, settings.policy);
  const { hostname } = parseUrlTarget(targetUrl);

  const recordAudit = async (status: AuditEntry['status'], detail?: string) => {
    const updated = await appendAuditEntry({
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      source,
      tool: toolName,
      hostname: hostname || '(local)',
      status,
      detail,
      durationMs: Date.now() - startedAt
    });
    notifySidePanel('AUDIT_UPDATED', updated.auditLog);
  };

  if (evaluation.decision === 'block') {
    await recordAudit('blocked', evaluation.reason);
    throw new Error(evaluation.reason);
  }

  // Inspecao deterministica pre-acao para bloquear exclusoes irreversiveis, acoes financeiras e campos sensiveis.
  if (targetTab?.id !== undefined && (toolName === 'computer' || toolName === 'form_input')) {
    const actionName = String(rawArgs.action || '');
    const keyName = String(rawArgs.key || '');
    const needsInspect =
      toolName === 'form_input' ||
      actionName === 'click' ||
      actionName === 'double_click' ||
      actionName === 'right_click' ||
      (actionName === 'press_key' && (keyName === 'Enter' || keyName === 'Space' || keyName === ' '));

    if (needsInspect) {
      const ctx = await sendToTab<ElementActionContext>(targetTab.id, {
        type: 'INSPECT_ELEMENT',
        refId: typeof rawArgs.refId === 'string' ? rawArgs.refId.trim() : undefined,
        x: typeof rawArgs.x === 'number' ? rawArgs.x : undefined,
        y: typeof rawArgs.y === 'number' ? rawArgs.y : undefined
      });
      const safety = evaluateElementActionSafety(
        toolName === 'form_input' ? 'form_input' : 'click',
        ctx
      );
      if (!safety.allowed) {
        const reason = safety.reason || 'Acao bloqueada pela politica de seguranca.';
        await recordAudit('blocked', reason);
        throw new Error(reason);
      }
    }
  }

  let approvalStatus: AuditEntry['status'] = 'allowed';
  if (evaluation.decision === 'ask') {
    const decision = await requestApproval({
      id: crypto.randomUUID(),
      source,
      tool: toolName,
      args: rawArgs,
      url: targetUrl || '',
      hostname: hostname || 'pagina-atual',
      reason: evaluation.reason,
      createdAt: Date.now()
    });

    if (decision === 'deny') {
      await recordAudit('denied', 'Acao recusada pelo usuario no Side Panel.');
      throw new Error(`Acao "${toolName}" recusada pelo usuario.`);
    }

    if (decision === 'allow_domain' && hostname) {
      const nextRules = [
        ...settings.policy.rules.filter((r) => r.pattern.toLowerCase() !== hostname),
        { pattern: hostname, action: 'allow' as const, note: 'Aprovado no Side Panel' }
      ];
      const nextSettings = await saveSettings({
        policy: { ...settings.policy, rules: nextRules }
      });
      notifySidePanel('SETTINGS_UPDATED', nextSettings);
    }

    approvalStatus = 'approved';
  }

  try {
    let result: unknown;

    switch (toolName) {
      case 'tabs_context': {
        const currentWindowOnly = rawArgs.currentWindowOnly !== false;
        const includeAllTabs = rawArgs.includeAllTabs === true;
        const session = await getSessionState();
        const tabs = await chrome.tabs.query(currentWindowOnly ? { currentWindow: true } : {});
        const groups = await chrome.tabGroups.query(currentWindowOnly ? { windowId: chrome.windows.WINDOW_ID_CURRENT } : {});
        const groupMap = new Map(groups.map((g) => [g.id, { title: g.title || '', color: g.color }]));

        const isRestrictedTab = (url?: string): boolean => {
          const { protocol, hostname } = parseUrlTarget(url);
          if (protocol && PROTECTED_PROTOCOLS.includes(protocol)) return true;
          if (hostname && isHardBlockedHost(hostname)) return true;
          return settings.policy.rules.some(
            (r) => r.action === 'block' && matchDomainPattern(hostname, r.pattern)
          );
        };

        const visibleTabs = tabs.filter((t) => {
          if (isRestrictedTab(t.url)) return false;
          if (includeAllTabs) return true;
          const inAgentGroup = session.tabGroupId !== null && t.groupId === session.tabGroupId;
          return t.active || inAgentGroup;
        });

        result = {
          tabs: visibleTabs.map((t) => ({
            id: t.id,
            title: t.title,
            url: t.url,
            active: t.active,
            groupId: t.groupId,
            group: t.groupId !== undefined && t.groupId >= 0 ? groupMap.get(t.groupId) || null : null
          }))
        };
        break;
      }

      case 'tabs_create': {
        const rawUrl = typeof rawArgs.url === 'string' && rawArgs.url.trim() ? rawArgs.url.trim() : 'about:blank';
        if (rawUrl !== 'about:blank') {
          const check = validateSafeWebUrl(rawUrl);
          if (!check.allowed) throw new Error(check.reason || 'URL bloqueada.');
        }
        const url =
          rawUrl === 'about:blank' || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)
            ? rawUrl
            : `https://${rawUrl}`;
        const active = rawArgs.active !== false;
        const tab = await chrome.tabs.create({ url, active });
        if (tab.id !== undefined && rawArgs.group !== false) {
          await ensureAgentTabGroup(tab.id);
        }
        if (tab.id !== undefined && url !== 'about:blank') {
          await waitForTabLoad(tab.id);
        }
        const refreshed = tab.id !== undefined ? await chrome.tabs.get(tab.id) : tab;
        const finalHost = parseUrlTarget(refreshed.url).hostname;
        if (finalHost && isHardBlockedHost(finalHost)) {
          if (refreshed.id !== undefined) await chrome.tabs.remove(refreshed.id).catch(() => {});
          throw new Error(`Redirecionamento para dominio financeiro bloqueado: "${finalHost}".`);
        }
        result = { id: refreshed.id, url: refreshed.url, title: refreshed.title };
        break;
      }

      case 'tabs_close': {
        const tabId = Number(rawArgs.tabId);
        if (!Number.isFinite(tabId)) throw new Error('Parametro "tabId" obrigatorio.');
        await chrome.tabs.remove(tabId);
        result = { ok: true, closedTabId: tabId };
        break;
      }

      case 'navigate': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        const action = typeof rawArgs.action === 'string' ? rawArgs.action : 'goto';

        if (action === 'back') {
          await chrome.tabs.goBack(tab.id);
        } else if (action === 'forward') {
          await chrome.tabs.goForward(tab.id);
        } else if (action === 'reload') {
          await chrome.tabs.reload(tab.id);
        } else {
          const rawUrl = String(rawArgs.url || '').trim();
          const check = validateSafeWebUrl(rawUrl);
          if (!check.allowed) throw new Error(check.reason || 'URL bloqueada.');
          const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
          await chrome.tabs.update(tab.id, { url: normalized });
        }

        await waitForTabLoad(tab.id);
        const updated = await chrome.tabs.get(tab.id);
        const finalHost = parseUrlTarget(updated.url).hostname;
        if (finalHost && isHardBlockedHost(finalHost)) {
          await chrome.tabs.goBack(tab.id).catch(() => {});
          throw new Error(`Navegacao bloqueada: destino "${finalHost}" e um dominio financeiro protegido.`);
        }
        result = { id: updated.id, url: updated.url, title: updated.title };
        break;
      }

      case 'read_page': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        result = await sendToTab(tab.id, {
          type: 'READ_PAGE',
          interactiveOnly: Boolean(rawArgs.interactiveOnly),
          maxElements: Number(rawArgs.maxElements || 120)
        });
        break;
      }

      case 'get_page_text': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        result = await sendToTab(tab.id, {
          type: 'GET_PAGE_TEXT',
          maxChars: Number(rawArgs.maxChars || 15000)
        });
        break;
      }

      case 'screenshot': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        const dataUrl = await captureTabScreenshot(tab.id, Boolean(rawArgs.fullPage));
        result = {
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          mimeType: 'image/png',
          dataUrl
        };
        break;
      }

      case 'computer': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        let x = typeof rawArgs.x === 'number' ? rawArgs.x : undefined;
        let y = typeof rawArgs.y === 'number' ? rawArgs.y : undefined;

        if ((x === undefined || y === undefined) && typeof rawArgs.refId === 'string' && rawArgs.refId.trim()) {
          const center = await sendToTab<{ x: number; y: number }>(tab.id, {
            type: 'GET_ELEMENT_CENTER',
            refId: rawArgs.refId.trim()
          });
          x = center.x;
          y = center.y;
        }

        await sendToTab(tab.id, { type: 'SHOW_INDICATOR', label: `AGY: ${String(rawArgs.action)}` }).catch(() => {});
        try {
          result = await runComputerAction(tab.id, {
            action: rawArgs.action as ComputerActionParams['action'],
            x,
            y,
            text: typeof rawArgs.text === 'string' ? rawArgs.text : undefined,
            key: typeof rawArgs.key === 'string' ? rawArgs.key : undefined,
            deltaY: typeof rawArgs.deltaY === 'number' ? rawArgs.deltaY : undefined
          });
        } finally {
          await sendToTab(tab.id, { type: 'HIDE_INDICATOR' }).catch(() => {});
        }
        break;
      }

      case 'form_input': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        const refId = String(rawArgs.refId || '').trim();
        if (!refId) throw new Error('Parametro "refId" obrigatorio para form_input.');

        await sendToTab(tab.id, { type: 'SHOW_INDICATOR', label: 'AGY: preenchendo campo' }).catch(() => {});
        try {
          result = await sendToTab(tab.id, {
            type: 'FORM_INPUT',
            refId,
            value: rawArgs.value,
            submit: Boolean(rawArgs.submit)
          });
        } finally {
          await sendToTab(tab.id, { type: 'HIDE_INDICATOR' }).catch(() => {});
        }
        break;
      }

      default:
        throw new Error(`Ferramenta desconhecida: ${toolName}`);
    }

    await recordAudit(approvalStatus);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordAudit('error', message);
    throw err;
  }
}
