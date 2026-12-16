import {
  AGENT_TAB_GROUP_TITLE,
  PROTECTED_PROTOCOLS,
  RECYCLE_TAB_AFTER_NAVIGATIONS,
  evaluateElementActionSafety,
  evaluateToolPermission,
  isHardBlockedHost,
  matchDomainPattern,
  parseUrlTarget,
  pickWorkerTabForReuse,
  sanitizePromptCredentials,
  selectExistingAgentGroupId,
  validateSafeWebUrl,
  type AuditEntry,
  type ElementActionContext,
  type ExtensionNoticePayload,
  type PendingApproval,
  type TabPoolCandidate
} from '@agy-browser/shared';
import { captureTabScreenshot, detachDebugger, runComputerAction, type ComputerActionParams } from './cdp-manager.js';
import { appendAuditEntry, getSessionState, getSettings, saveSettings, updateSessionState } from './storage.js';

type ApprovalDecision = 'approve_once' | 'allow_domain' | 'deny';

const pendingResolvers = new Map<string, (decision: ApprovalDecision) => void>();
let cloudNoticeEmitter: ((notice: ExtensionNoticePayload) => void) | null = null;

export function setCloudNoticeEmitter(emitter: ((notice: ExtensionNoticePayload) => void) | null): void {
  cloudNoticeEmitter = emitter;
}

export function setActionWarningBadge(active: boolean): void {
  try {
    void chrome.action.setBadgeText({ text: active ? '!' : '' });
    if (active) {
      void chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
    }
  } catch {
    // ignore
  }
}

function emitCloudNotice(notice: ExtensionNoticePayload): void {
  if (!cloudNoticeEmitter) return;
  try {
    cloudNoticeEmitter(notice);
  } catch {
    // ignore
  }
}

export async function focusTabInBrowser(
  tabId?: number,
  url?: string
): Promise<{ focused: boolean; tabId?: number; url?: string; openedNew?: boolean }> {
  setActionWarningBadge(false);

  if (typeof tabId === 'number' && Number.isFinite(tabId) && tabId > 0) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      if (tab.id !== undefined) {
        await chrome.tabs.update(tab.id, { active: true });
      }
      return { focused: true, tabId: tab.id, url: tab.url };
    } catch {
      // Aba nao encontrada por ID; tenta por URL abaixo.
    }
  }

  const normalizedUrl = typeof url === 'string' ? url.trim() : '';
  if (normalizedUrl) {
    const allTabs = await chrome.tabs.query({});
    const targetHost = parseUrlTarget(normalizedUrl).hostname;
    const match = allTabs.find((t) => {
      if (!t.url) return false;
      if (t.url === normalizedUrl || t.url.startsWith(normalizedUrl)) return true;
      return Boolean(targetHost && parseUrlTarget(t.url).hostname === targetHost);
    });
    if (match && match.id !== undefined) {
      if (match.windowId !== undefined) {
        await chrome.windows.update(match.windowId, { focused: true }).catch(() => {});
      }
      await chrome.tabs.update(match.id, { active: true });
      return { focused: true, tabId: match.id, url: match.url };
    }

    const safety = validateSafeWebUrl(normalizedUrl);
    if (safety.allowed) {
      const created = await chrome.tabs.create({ url: normalizedUrl, active: true });
      if (created.windowId !== undefined) {
        await chrome.windows.update(created.windowId, { focused: true }).catch(() => {});
      }
      return { focused: true, tabId: created.id, url: created.url, openedNew: true };
    }
  }

  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeTab?.windowId !== undefined) {
    await chrome.windows.update(activeTab.windowId, { focused: true }).catch(() => {});
  }
  return { focused: Boolean(activeTab), tabId: activeTab?.id, url: activeTab?.url };
}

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

async function sendToTab<T = unknown>(
  tabId: number,
  message: Record<string, unknown>,
  timeoutMs = 15000
): Promise<T> {
  await ensureContentScript(tabId);
  const response = await new Promise<{ ok?: boolean; data?: T; error?: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Tempo limite (${Math.round(timeoutMs / 1000)}s) aguardando resposta da aba ${tabId}.`));
    }, timeoutMs);
    chrome.tabs
      .sendMessage(tabId, message)
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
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

interface TabUsageInfo {
  lastUsedAt: number;
  navCount: number;
  agentOwned: boolean;
}

const tabUsageMap = new Map<number, TabUsageInfo>();

export function releaseTabState(tabId: number): void {
  tabUsageMap.delete(tabId);
}

function recordTabUsage(
  tabId: number,
  options: { incrementNav?: boolean; markOwned?: boolean; resetNav?: boolean } = {}
): TabUsageInfo {
  const prev = tabUsageMap.get(tabId) || { lastUsedAt: 0, navCount: 0, agentOwned: false };
  const navCount = options.resetNav ? 1 : options.incrementNav ? prev.navCount + 1 : prev.navCount;
  const next: TabUsageInfo = {
    lastUsedAt: Date.now(),
    navCount,
    agentOwned: prev.agentOwned || Boolean(options.markOwned)
  };
  tabUsageMap.set(tabId, next);
  return next;
}

async function consolidateDuplicateAgentGroups(windowId: number, canonicalGroupId: number): Promise<void> {
  try {
    const groups = await chrome.tabGroups.query({ windowId });
    const duplicates = groups.filter(
      (g) => (g.title || '').trim() === AGENT_TAB_GROUP_TITLE && g.id !== canonicalGroupId
    );
    for (const dup of duplicates) {
      const dupTabs = await chrome.tabs.query({ groupId: dup.id });
      const ids = dupTabs.map((t) => t.id).filter((id): id is number => id !== undefined);
      if (ids.length > 0) {
        await chrome.tabs.group({ tabIds: ids as [number, ...number[]], groupId: canonicalGroupId });
      }
    }
  } catch {
    // Melhor esforco para consolidar grupos duplicados.
  }
}

async function findExistingAgentGroupId(windowId: number): Promise<number | null> {
  const session = await getSessionState();
  const groups = await chrome.tabGroups.query({ windowId });
  return selectExistingAgentGroupId(
    groups.map((g) => ({ id: g.id, title: g.title })),
    session.tabGroupId
  );
}

async function ensureAgentTabGroup(tabId: number): Promise<number | null> {
  try {
    const tab = await chrome.tabs.get(tabId);
    const windowId = tab.windowId;
    const session = await getSessionState();

    const existingGroupId =
      windowId !== undefined ? await findExistingAgentGroupId(windowId) : session.tabGroupId;

    if (existingGroupId !== null) {
      try {
        await chrome.tabGroups.get(existingGroupId);
        if (tab.groupId !== existingGroupId) {
          await chrome.tabs.group({ tabIds: [tabId], groupId: existingGroupId });
        }
        if (windowId !== undefined) {
          await consolidateDuplicateAgentGroups(windowId, existingGroupId);
        }
        if (session.tabGroupId !== existingGroupId) {
          await updateSessionState({ tabGroupId: existingGroupId });
        }
        return existingGroupId;
      } catch {
        // Grupo deixou de existir antes de agrupar; cria um novo abaixo.
      }
    }

    const createdGroupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(createdGroupId, {
      title: AGENT_TAB_GROUP_TITLE,
      color: 'blue'
    });
    await updateSessionState({ tabGroupId: createdGroupId });
    return createdGroupId;
  } catch {
    return null;
  }
}

async function closeTabsSafely(tabIds: number[]): Promise<number[]> {
  const closed: number[] = [];
  for (const id of tabIds) {
    if (!Number.isFinite(id)) continue;
    await detachDebugger(id);
    releaseTabState(id);
    try {
      await chrome.tabs.remove(id);
      closed.push(id);
    } catch {
      // Aba pode ja ter sido fechada manualmente.
    }
  }
  return closed;
}

async function assertSafeRedirectDestination(
  tabId: number,
  fallback: 'remove' | 'back'
): Promise<chrome.tabs.Tab> {
  const refreshed = await chrome.tabs.get(tabId);
  const finalHost = parseUrlTarget(refreshed.url).hostname;
  if (finalHost && isHardBlockedHost(finalHost)) {
    if (fallback === 'remove') {
      await closeTabsSafely([tabId]);
    } else {
      await chrome.tabs.goBack(tabId).catch(() => {});
    }
    throw new Error(`Navegacao bloqueada: destino "${finalHost}" e um dominio financeiro protegido.`);
  }
  return refreshed;
}

async function requestApproval(approval: PendingApproval, tabId?: number): Promise<ApprovalDecision> {
  await updateSessionState({ pendingApproval: approval });
  notifySidePanel('PENDING_APPROVAL_UPDATED', approval);
  if (approval.source === 'cloud') {
    setActionWarningBadge(true);
    emitCloudNotice({
      type: 'extension_notice',
      level: 'approval_required',
      approvalId: approval.id,
      tool: approval.tool,
      hostname: approval.hostname,
      url: approval.url,
      reason: approval.reason,
      tabId
    });
  }

  const timeoutMs = approval.source === 'cloud' ? 55000 : 120000;
  return await new Promise<ApprovalDecision>((resolve) => {
    const timer = setTimeout(() => {
      if (pendingResolvers.has(approval.id)) {
        pendingResolvers.delete(approval.id);
        resolve('deny');
      }
    }, timeoutMs);

    pendingResolvers.set(approval.id, (decision) => {
      clearTimeout(timer);
      resolve(decision);
    });
  }).finally(async () => {
    setActionWarningBadge(false);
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
  source: 'sidepanel' | 'mcp' | 'cloud' = 'sidepanel'
): Promise<unknown> {
  const startedAt = Date.now();
  checkRateLimit();
  const settings = await getSettings();

  let targetUrl = typeof rawArgs.url === 'string' ? rawArgs.url : undefined;
  let targetTab: chrome.tabs.Tab | undefined;

  if (toolName !== 'tabs_context' && toolName !== 'tabs_create') {
    const requestedTabId =
      rawArgs.tabId !== undefined
        ? rawArgs.tabId
        : Array.isArray(rawArgs.tabIds) && rawArgs.tabIds.length > 0
          ? rawArgs.tabIds[0]
          : undefined;
    if (toolName === 'transcribe_video' && requestedTabId === undefined && targetUrl) {
      const allTabs = await chrome.tabs.query({});
      const ytMatch = targetUrl.match(
        /(?:youtube\.com\/watch\?.*?v=|youtu\.be\/|youtube\.com\/shorts\/)([A-Za-z0-9_-]{11})/i
      );
      const wantedYtId = ytMatch?.[1] || '';
      const matchedTab =
        allTabs.find((t) => {
          if (!t.url) return false;
          if (t.url === targetUrl) return true;
          if (wantedYtId && t.url.includes(wantedYtId)) return true;
          return wantedYtId ? /(?:^|\.)youtube\.com$/i.test(parseUrlTarget(t.url).hostname) : false;
        }) || (await resolveTargetTab(undefined).catch(() => undefined));
      targetTab = matchedTab;
      if (!targetUrl && targetTab?.url) {
        targetUrl = targetTab.url;
      }
    } else {
      targetTab = await resolveTargetTab(requestedTabId);
      if (!targetUrl) {
        targetUrl = targetTab.url;
      }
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
    if (source === 'cloud') {
      emitCloudNotice({
        type: 'extension_notice',
        level: 'security_blocked',
        tool: toolName,
        hostname,
        url: targetUrl,
        reason: evaluation.reason,
        tabId: targetTab?.id
      });
    }
    throw new Error(evaluation.reason);
  }

  // Inspecao deterministica pre-acao para bloquear exclusoes irreversiveis, acoes financeiras, login e campos sensiveis.
  if (targetTab?.id !== undefined && (toolName === 'computer' || toolName === 'form_input')) {
    const actionName = String(rawArgs.action || '');
    const keyName = String(rawArgs.key || '');

    if (
      (toolName === 'form_input' && typeof rawArgs.value === 'string' && sanitizePromptCredentials(rawArgs.value).hasCredentials) ||
      (actionName === 'type' && typeof rawArgs.text === 'string' && sanitizePromptCredentials(rawArgs.text).hasCredentials)
    ) {
      const reason = 'Bloqueio permanente: credenciais ou senhas nao podem ser digitadas automaticamente pela extensao.';
      await recordAudit('blocked', reason);
      if (source === 'cloud') {
        emitCloudNotice({
          type: 'extension_notice',
          level: 'security_blocked',
          tool: toolName,
          hostname,
          url: targetUrl,
          reason,
          tabId: targetTab?.id
        });
      }
      throw new Error(reason);
    }

    const needsInspect =
      toolName === 'form_input' ||
      actionName === 'click' ||
      actionName === 'double_click' ||
      actionName === 'right_click' ||
      actionName === 'type' ||
      (actionName === 'press_key' && (keyName === 'Enter' || keyName === 'Space' || keyName === ' '));

    if (needsInspect) {
      const ctx = await sendToTab<ElementActionContext>(targetTab.id, {
        type: 'INSPECT_ELEMENT',
        refId: typeof rawArgs.refId === 'string' ? rawArgs.refId.trim() : undefined,
        x: typeof rawArgs.x === 'number' ? rawArgs.x : undefined,
        y: typeof rawArgs.y === 'number' ? rawArgs.y : undefined
      });
      const safetyKind = toolName === 'form_input' ? 'form_input' : actionName === 'type' ? 'type' : 'click';
      const safety = evaluateElementActionSafety(safetyKind, ctx);
      if (!safety.allowed) {
        const reason = safety.reason || 'Acao bloqueada pela politica de seguranca.';
        await recordAudit('blocked', reason);
        if (source === 'cloud') {
          emitCloudNotice({
            type: 'extension_notice',
            level: 'security_blocked',
            tool: toolName,
            hostname,
            url: targetUrl,
            reason,
            tabId: targetTab?.id
          });
        }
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
    }, targetTab?.id);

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
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const targetWindowId = activeTab?.windowId;
        const resolvedAgentGroupId =
          targetWindowId !== undefined
            ? await findExistingAgentGroupId(targetWindowId)
            : (await getSessionState()).tabGroupId;
        const tabs = await chrome.tabs.query(currentWindowOnly ? { currentWindow: true } : {});
        const groups = await chrome.tabGroups.query(
          currentWindowOnly ? { windowId: chrome.windows.WINDOW_ID_CURRENT } : {}
        );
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
          const groupTitle = t.groupId !== undefined && t.groupId >= 0 ? groupMap.get(t.groupId)?.title : '';
          const inAgentGroup =
            (resolvedAgentGroupId !== null && t.groupId === resolvedAgentGroupId) ||
            groupTitle === AGENT_TAB_GROUP_TITLE;
          return t.active || inAgentGroup;
        });

        result = {
          agentGroupId: resolvedAgentGroupId,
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
        const shouldGroup = rawArgs.group !== false;
        const forceReuse = rawArgs.reuse === true;

        if (shouldGroup) {
          const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          const windowId = activeTab?.windowId;
          const existingGroupId = windowId !== undefined ? await findExistingAgentGroupId(windowId) : null;

          if (existingGroupId !== null) {
            if (windowId !== undefined) {
              await consolidateDuplicateAgentGroups(windowId, existingGroupId);
            }
            const groupTabs = await chrome.tabs.query({ groupId: existingGroupId });
            const candidates: TabPoolCandidate[] = groupTabs
              .filter((t): t is chrome.tabs.Tab & { id: number } => t.id !== undefined)
              .map((t) => {
                const stats = tabUsageMap.get(t.id);
                return {
                  id: t.id,
                  active: Boolean(t.active),
                  lastUsedAt: stats?.lastUsedAt || 0,
                  navCount: stats?.navCount || 0,
                  agentOwned: stats?.agentOwned ?? true
                };
              });

            const reusePlan = pickWorkerTabForReuse(candidates, { forceReuse });
            if (reusePlan) {
              if (reusePlan.shouldRecycle) {
                const fresh = await chrome.tabs.create({ url, active, windowId });
                if (fresh.id !== undefined) {
                  await ensureAgentTabGroup(fresh.id);
                  recordTabUsage(fresh.id, { markOwned: true, resetNav: true });
                  if (url !== 'about:blank') await waitForTabLoad(fresh.id);
                  const refreshed = await assertSafeRedirectDestination(fresh.id, 'remove');
                  await closeTabsSafely([reusePlan.tab.id]);
                  result = {
                    id: refreshed.id,
                    url: refreshed.url,
                    title: refreshed.title,
                    recycledFromTabId: reusePlan.tab.id
                  };
                } else {
                  result = { id: fresh.id, url: fresh.url, title: fresh.title };
                }
                break;
              }

              await chrome.tabs.update(reusePlan.tab.id, { url, active });
              recordTabUsage(reusePlan.tab.id, { incrementNav: true, markOwned: reusePlan.tab.agentOwned });
              if (url !== 'about:blank') await waitForTabLoad(reusePlan.tab.id);
              const refreshed = await assertSafeRedirectDestination(reusePlan.tab.id, 'back');
              result = {
                id: refreshed.id,
                url: refreshed.url,
                title: refreshed.title,
                reused: true
              };
              break;
            }
          }
        }

        const tab = await chrome.tabs.create({ url, active });
        if (tab.id !== undefined) {
          if (shouldGroup) await ensureAgentTabGroup(tab.id);
          recordTabUsage(tab.id, { markOwned: true, resetNav: url !== 'about:blank' });
          if (url !== 'about:blank') {
            await waitForTabLoad(tab.id);
          }
          const refreshed = await assertSafeRedirectDestination(tab.id, 'remove');
          result = { id: refreshed.id, url: refreshed.url, title: refreshed.title };
        } else {
          result = { id: tab.id, url: tab.url, title: tab.title };
        }
        break;
      }

      case 'tabs_close': {
        const rawIds: number[] = [];
        if (rawArgs.tabId !== undefined) {
          const singleId = Number(rawArgs.tabId);
          if (Number.isFinite(singleId)) rawIds.push(singleId);
        }
        if (Array.isArray(rawArgs.tabIds)) {
          for (const item of rawArgs.tabIds) {
            const parsed = Number(item);
            if (Number.isFinite(parsed) && !rawIds.includes(parsed)) rawIds.push(parsed);
          }
        }
        if (rawIds.length === 0) throw new Error('Parametro "tabId" ou "tabIds" obrigatorio.');
        const closedTabIds = await closeTabsSafely(rawIds);
        result = { ok: true, closedTabId: closedTabIds[0], closedTabIds };
        break;
      }

      case 'navigate': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        const action = typeof rawArgs.action === 'string' ? rawArgs.action : 'goto';

        if (action === 'back') {
          await chrome.tabs.goBack(tab.id);
          recordTabUsage(tab.id);
        } else if (action === 'forward') {
          await chrome.tabs.goForward(tab.id);
          recordTabUsage(tab.id);
        } else if (action === 'reload') {
          await chrome.tabs.reload(tab.id);
          recordTabUsage(tab.id);
        } else {
          const rawUrl = String(rawArgs.url || '').trim();
          const check = validateSafeWebUrl(rawUrl);
          if (!check.allowed) throw new Error(check.reason || 'URL bloqueada.');
          const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
          const stats = recordTabUsage(tab.id, { incrementNav: true });

          // Recicla aba operaria do agente periodicamente para evitar vazamento de memoria em rotinas de 24h.
          if (stats.agentOwned && !tab.pinned && stats.navCount >= RECYCLE_TAB_AFTER_NAVIGATIONS) {
            const fresh = await chrome.tabs.create({
              url: normalized,
              active: Boolean(tab.active),
              windowId: tab.windowId
            });
            if (fresh.id !== undefined) {
              await ensureAgentTabGroup(fresh.id);
              recordTabUsage(fresh.id, { markOwned: true, resetNav: true });
              await waitForTabLoad(fresh.id);
              const refreshed = await assertSafeRedirectDestination(fresh.id, 'remove');
              await closeTabsSafely([tab.id]);
              result = {
                id: refreshed.id,
                url: refreshed.url,
                title: refreshed.title,
                recycledFromTabId: tab.id
              };
              break;
            }
          }

          await chrome.tabs.update(tab.id, { url: normalized });
        }

        await waitForTabLoad(tab.id);
        const updated = await assertSafeRedirectDestination(tab.id, 'back');
        result = { id: updated.id, url: updated.url, title: updated.title };
        break;
      }

      case 'read_page': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        recordTabUsage(tab.id);
        result = await sendToTab(tab.id, {
          type: 'READ_PAGE',
          interactiveOnly: Boolean(rawArgs.interactiveOnly),
          inViewportOnly: Boolean(rawArgs.inViewportOnly),
          query: typeof rawArgs.query === 'string' ? rawArgs.query.trim() : undefined,
          maxElements: Number(rawArgs.maxElements || 220)
        });
        break;
      }

      case 'get_page_text': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        recordTabUsage(tab.id);
        result = await sendToTab(tab.id, {
          type: 'GET_PAGE_TEXT',
          maxChars: Number(rawArgs.maxChars || 15000)
        });
        break;
      }

      case 'screenshot': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        recordTabUsage(tab.id);
        const rawFmt = typeof rawArgs.format === 'string' ? rawArgs.format.toLowerCase() : 'png';
        const format: 'png' | 'jpeg' = rawFmt === 'jpeg' || rawFmt === 'jpg' ? 'jpeg' : 'png';
        const quality = typeof rawArgs.quality === 'number' ? rawArgs.quality : undefined;
        const dataUrl = await captureTabScreenshot(tab.id, {
          fullPage: Boolean(rawArgs.fullPage),
          format,
          quality
        });
        const detectedMime = dataUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png';
        result = {
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          mimeType: detectedMime,
          dataUrl
        };
        break;
      }

      case 'computer': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        recordTabUsage(tab.id);
        const compAction = rawArgs.action as ComputerActionParams['action'];
        const deltaX = typeof rawArgs.deltaX === 'number' ? rawArgs.deltaX : 0;
        const deltaY = typeof rawArgs.deltaY === 'number' ? rawArgs.deltaY : 450;
        let x = typeof rawArgs.x === 'number' ? rawArgs.x : undefined;
        let y = typeof rawArgs.y === 'number' ? rawArgs.y : undefined;

        if (compAction === 'scroll' && !tab.active) {
          result = await sendToTab(tab.id, {
            type: 'SCROLL_BY',
            deltaX,
            deltaY,
            refId: typeof rawArgs.refId === 'string' ? rawArgs.refId.trim() : undefined,
            x,
            y
          });
          break;
        }

        if ((x === undefined || y === undefined) && typeof rawArgs.refId === 'string' && rawArgs.refId.trim()) {
          const center = await sendToTab<{ x: number; y: number }>(tab.id, {
            type: 'GET_ELEMENT_CENTER',
            refId: rawArgs.refId.trim()
          });
          x = center.x;
          y = center.y;
        }

        chrome.tabs.sendMessage(tab.id, { type: 'SHOW_INDICATOR', label: `AGY: ${String(rawArgs.action)}` }).catch(() => {});
        try {
          try {
            result = await runComputerAction(tab.id, {
              action: compAction,
              x,
              y,
              text: typeof rawArgs.text === 'string' ? rawArgs.text : undefined,
              key: typeof rawArgs.key === 'string' ? rawArgs.key : undefined,
              deltaX: typeof rawArgs.deltaX === 'number' ? rawArgs.deltaX : undefined,
              deltaY: typeof rawArgs.deltaY === 'number' ? rawArgs.deltaY : undefined
            });
          } catch (cdpErr) {
            const msg = cdpErr instanceof Error ? cdpErr.message : String(cdpErr);
            if (compAction === 'scroll' && msg.includes('CDP_TIMEOUT')) {
              result = await sendToTab(tab.id, {
                type: 'SCROLL_BY',
                deltaX,
                deltaY,
                refId: typeof rawArgs.refId === 'string' ? rawArgs.refId.trim() : undefined,
                x,
                y
              });
            } else {
              throw cdpErr;
            }
          }
        } finally {
          chrome.tabs.sendMessage(tab.id, { type: 'HIDE_INDICATOR' }).catch(() => {});
        }
        break;
      }

      case 'form_input': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        recordTabUsage(tab.id);
        const refId = String(rawArgs.refId || '').trim();
        if (!refId) throw new Error('Parametro "refId" obrigatorio para form_input.');

        chrome.tabs.sendMessage(tab.id, { type: 'SHOW_INDICATOR', label: 'AGY: preenchendo campo' }).catch(() => {});
        try {
          result = await sendToTab(tab.id, {
            type: 'FORM_INPUT',
            refId,
            value: rawArgs.value,
            submit: Boolean(rawArgs.submit)
          });
        } finally {
          chrome.tabs.sendMessage(tab.id, { type: 'HIDE_INDICATOR' }).catch(() => {});
        }
        break;
      }

      case 'transcribe_video': {
        const effectiveUrl = String(targetUrl || targetTab?.url || '').trim();
        if (effectiveUrl) {
          const check = validateSafeWebUrl(effectiveUrl);
          if (!check.allowed) throw new Error(check.reason || 'URL bloqueada pela politica de seguranca.');
        }

        const language = typeof rawArgs.language === 'string' && rawArgs.language.trim() ? rawArgs.language.trim() : 'pt';
        const startSeconds = typeof rawArgs.startSeconds === 'number' ? rawArgs.startSeconds : undefined;
        const endSeconds = typeof rawArgs.endSeconds === 'number' ? rawArgs.endSeconds : undefined;
        const query = typeof rawArgs.query === 'string' ? rawArgs.query.trim() : undefined;
        const maxChars = Math.max(2000, Math.min(Number(rawArgs.maxChars || 90000), 150000));
        const localOnly = rawArgs.localOnly === true;

        let localData: Record<string, unknown> | null = null;
        if (targetTab?.id !== undefined && targetTab.url && /^https?:\/\//i.test(targetTab.url)) {
          const tabHost = parseUrlTarget(targetTab.url).hostname;
          const reqHost = effectiveUrl ? parseUrlTarget(effectiveUrl).hostname : tabHost;
          const bothYoutube =
            /(?:youtube\.com|youtu\.be)$/i.test(tabHost) && /(?:youtube\.com|youtu\.be)$/i.test(reqHost);
          const samePage = !effectiveUrl || targetTab.url === effectiveUrl || bothYoutube;

          if (samePage) {
            recordTabUsage(targetTab.id);
            chrome.tabs
              .sendMessage(targetTab.id, { type: 'SHOW_INDICATOR', label: 'HubAgy: extraindo transcricao do video' })
              .catch(() => {});
            try {
              localData = await sendToTab<Record<string, unknown>>(
                targetTab.id,
                {
                  type: 'EXTRACT_VIDEO_TRANSCRIPT',
                  url: effectiveUrl || targetTab.url,
                  language,
                  startSeconds,
                  endSeconds,
                  query,
                  maxChars
                },
                45000
              );
            } catch {
              localData = null;
            } finally {
              chrome.tabs.sendMessage(targetTab.id, { type: 'HIDE_INDICATOR' }).catch(() => {});
            }
          }
        }

        if (
          localData &&
          localData.ok === true &&
          typeof localData.transcript === 'string' &&
          localData.transcript.trim().length > 20
        ) {
          result = localData;
          break;
        }

        if (localOnly) {
          result = localData || {
            ok: false,
            error: 'Transcricao local indisponivel na aba atual.'
          };
          break;
        }

        const apiToken = (settings.painelAgy?.apiToken || '').trim();
        const rawBaseUrl = (settings.painelAgy?.baseUrl || 'https://app.hubagy.com').trim().replace(/\/+$/, '');
        const baseUrl = /^https?:\/\//i.test(rawBaseUrl) ? rawBaseUrl : `https://${rawBaseUrl}`;
        if (!apiToken) {
          throw new Error(
            (localData && typeof localData.error === 'string' ? `${localData.error} ` : '') +
              'Faca login no HubAgy para usar a transcricao por audio em nuvem.'
          );
        }

        if (targetTab?.id !== undefined) {
          chrome.tabs
            .sendMessage(targetTab.id, { type: 'SHOW_INDICATOR', label: 'HubAgy: transcrevendo audio em nuvem...' })
            .catch(() => {});
        }
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 240000);
          try {
            const resp = await fetch(`${baseUrl}/api/v1/extension/transcribe-video`, {
              method: 'POST',
              signal: ctrl.signal,
              headers: {
                'Content-Type': 'application/json',
                'x-api-key': apiToken,
                Authorization: `Bearer ${apiToken}`
              },
              body: JSON.stringify({
                url: effectiveUrl,
                mediaUrl: typeof localData?.mediaUrl === 'string' ? localData.mediaUrl : undefined,
                title:
                  (typeof localData?.title === 'string' && localData.title) ||
                  targetTab?.title ||
                  undefined,
                tabId: targetTab?.id,
                language,
                startSeconds,
                endSeconds,
                query,
                maxChars
              })
            });
            const cloudJson = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
            if (!resp.ok || !cloudJson?.ok) {
              throw new Error(
                (typeof cloudJson?.error === 'string' && cloudJson.error) ||
                  `Falha na transcricao em nuvem (HTTP ${resp.status}).`
              );
            }
            result = cloudJson;
          } finally {
            clearTimeout(timer);
          }
        } finally {
          if (targetTab?.id !== undefined) {
            chrome.tabs.sendMessage(targetTab.id, { type: 'HIDE_INDICATOR' }).catch(() => {});
          }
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
