import {
  AGENT_TAB_GROUP_TITLE,
  PROTECTED_PROTOCOLS,
  RECYCLE_TAB_AFTER_NAVIGATIONS,
  decideTabAcquisitionStrategy,
  evaluateElementActionSafety,
  evaluateToolPermission,
  isHardBlockedHost,
  matchDomainPattern,
  parseUrlTarget,
  pickWorkerTabForReuse,
  promptLikelyTargetsCurrentPage,
  sanitizePromptCredentials,
  selectExistingAgentGroupId,
  selectFallbackGroupTabId,
  validateSafeWebUrl,
  type AuditEntry,
  type ElementActionContext,
  type ExtensionNoticePayload,
  type PageStateProbe,
  type PendingApproval,
  type TabAcquisitionStrategy,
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

async function markTabNonDiscardable(tabId: number): Promise<void> {
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    // Algumas abas especiais nao aceitam autoDiscardable.
  }
}

async function setWorkingTabId(tabId: number | null): Promise<void> {
  if (tabId !== null) {
    await markTabNonDiscardable(tabId);
  }
  const current = await getSessionState();
  if (current.workingTabId !== tabId) {
    const next = await updateSessionState({ workingTabId: tabId });
    notifySidePanel('SESSION_UPDATED', next);
  }
}

async function getAgentGroupTabsInWindow(windowId?: number): Promise<{
  agentGroupId: number | null;
  tabs: chrome.tabs.Tab[];
}> {
  let resolvedWindowId = windowId;
  if (resolvedWindowId === undefined) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    resolvedWindowId = active?.windowId;
  }
  const session = await getSessionState();
  const agentGroupId =
    resolvedWindowId !== undefined ? await findExistingAgentGroupId(resolvedWindowId) : session.tabGroupId;
  if (agentGroupId === null) {
    return { agentGroupId: null, tabs: [] };
  }
  try {
    await chrome.tabGroups.get(agentGroupId);
    const tabs = await chrome.tabs.query({ groupId: agentGroupId });
    return { agentGroupId, tabs };
  } catch {
    return { agentGroupId: null, tabs: [] };
  }
}

async function isTabInAgentGroup(tab: chrome.tabs.Tab): Promise<{
  inGroup: boolean;
  agentGroupId: number | null;
}> {
  if (tab.windowId === undefined) {
    const session = await getSessionState();
    const inGroup = session.tabGroupId !== null && tab.groupId === session.tabGroupId;
    return { inGroup, agentGroupId: session.tabGroupId };
  }
  const agentGroupId = await findExistingAgentGroupId(tab.windowId);
  const inGroup = agentGroupId !== null && tab.groupId !== undefined && tab.groupId === agentGroupId;
  return { inGroup, agentGroupId };
}

function buildTabPoolCandidates(tabs: chrome.tabs.Tab[]): TabPoolCandidate[] {
  return tabs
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
}

async function resolveMappedCloneTab(sourceTabId: number): Promise<chrome.tabs.Tab | null> {
  const mapping = clonedTabRedirectMap.get(sourceTabId);
  if (!mapping) return null;

  try {
    const sourceTab = await chrome.tabs.get(sourceTabId).catch(() => null);
    // Se o usuario navegou a aba original para outra URL, invalida o mapeamento antigo.
    if (sourceTab?.url && mapping.sourceUrl && sourceTab.url !== mapping.sourceUrl) {
      clonedTabRedirectMap.delete(sourceTabId);
      return null;
    }
    const clonedTab = await chrome.tabs.get(mapping.targetTabId);
    const { inGroup } = await isTabInAgentGroup(clonedTab);
    if (!inGroup) {
      clonedTabRedirectMap.delete(sourceTabId);
      return null;
    }
    return clonedTab;
  } catch {
    clonedTabRedirectMap.delete(sourceTabId);
    return null;
  }
}

async function resolveTargetTab(tabId?: unknown, toolName?: string): Promise<chrome.tabs.Tab> {
  if (typeof tabId === 'number' && Number.isFinite(tabId)) {
    if (toolName !== 'tabs_close' && toolName !== 'transcribe_video') {
      const mapped = await resolveMappedCloneTab(tabId);
      if (mapped) {
        return mapped;
      }
    }
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      const session = await getSessionState();
      const { tabs: groupTabs } = await getAgentGroupTabsInWindow();
      const fallbackId = selectFallbackGroupTabId(buildTabPoolCandidates(groupTabs), session.workingTabId);
      if (fallbackId !== null) {
        const fallbackTab = groupTabs.find((t) => t.id === fallbackId);
        if (fallbackTab) {
          throw new Error(
            `Aba ${tabId} nao existe mais. A aba ativa no grupo HubAgy e tabId=${fallbackTab.id} (${fallbackTab.title || 'sem titulo'} - ${fallbackTab.url || ''}). Repita usando este tabId.`
          );
        }
      }
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active?.id !== undefined) {
        throw new Error(
          `Aba ${tabId} nao existe mais. A aba ativa atual e tabId=${active.id} (${active.title || 'sem titulo'} - ${active.url || ''}). Repita usando este tabId.`
        );
      }
      throw new Error(`Aba ${tabId} nao existe mais.`);
    }
  }

  // Sem tabId explicito: prioriza estritamente a aba de trabalho (workingTabId) ou o grupo HubAgy,
  // impedindo que a troca manual de aba pelo usuario quebre o raciocinio do agente.
  const session = await getSessionState();
  if (session.workingTabId !== null) {
    try {
      const pinned = await chrome.tabs.get(session.workingTabId);
      const { inGroup } = await isTabInAgentGroup(pinned);
      if (inGroup) {
        return pinned;
      }
    } catch {
      await setWorkingTabId(null);
    }
  }

  const { tabs: groupTabs } = await getAgentGroupTabsInWindow();
  const groupCandidateId = selectFallbackGroupTabId(buildTabPoolCandidates(groupTabs), session.workingTabId);
  if (groupCandidateId !== null) {
    const groupTab = groupTabs.find((t) => t.id === groupCandidateId);
    if (groupTab) {
      await setWorkingTabId(groupCandidateId);
      return groupTab;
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

interface ClonedRedirectEntry {
  targetTabId: number;
  sourceUrl: string;
  createdAt: number;
}

const tabUsageMap = new Map<number, TabUsageInfo>();
const clonedTabRedirectMap = new Map<number, ClonedRedirectEntry>();

export function resetConversationTabBinding(): void {
  clonedTabRedirectMap.clear();
}

export function releaseTabState(tabId: number): void {
  tabUsageMap.delete(tabId);
  clonedTabRedirectMap.delete(tabId);
  for (const [srcId, entry] of clonedTabRedirectMap.entries()) {
    if (entry.targetTabId === tabId) {
      clonedTabRedirectMap.delete(srcId);
    }
  }
  void (async () => {
    try {
      const session = await getSessionState();
      if (session.workingTabId === tabId) {
        const { tabs: groupTabs } = await getAgentGroupTabsInWindow();
        const remaining = groupTabs.filter((t) => t.id !== tabId);
        const nextWorkingId = selectFallbackGroupTabId(buildTabPoolCandidates(remaining), null);
        await setWorkingTabId(nextWorkingId);
      }
    } catch {
      // ignora durante shutdown
    }
  })();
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
    await markTabNonDiscardable(tabId);
    const updated = await updateSessionState({ tabGroupId: createdGroupId });
    notifySidePanel('SESSION_UPDATED', updated);
    return createdGroupId;
  } catch {
    return null;
  }
}

async function probeTabLocalState(tabId: number): Promise<PageStateProbe | null> {
  try {
    return await sendToTab<PageStateProbe>(tabId, { type: 'PROBE_PAGE_STATE' }, 2500);
  } catch {
    return null;
  }
}

async function openOrReuseGroupTab(params: {
  url: string;
  active: boolean;
  windowId?: number;
  forceReuse?: boolean;
  excludeWorkingTab?: boolean;
}): Promise<{
  tab: chrome.tabs.Tab;
  reused?: boolean;
  recycledFromTabId?: number;
  agentGroupId: number | null;
}> {
  const { url, active, forceReuse = false, excludeWorkingTab = false } = params;
  const session = await getSessionState();
  let windowId = params.windowId;
  if (windowId === undefined) {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    windowId = activeTab?.windowId;
  }

  const existingGroupId = windowId !== undefined ? await findExistingAgentGroupId(windowId) : null;
  if (existingGroupId !== null) {
    if (windowId !== undefined) {
      await consolidateDuplicateAgentGroups(windowId, existingGroupId);
    }
    const groupTabs = await chrome.tabs.query({ groupId: existingGroupId });
    const candidates = buildTabPoolCandidates(groupTabs);
    const excludeTabIds = excludeWorkingTab && session.workingTabId !== null ? [session.workingTabId] : [];
    const reusePlan = pickWorkerTabForReuse(candidates, { forceReuse, excludeTabIds });

    if (reusePlan) {
      if (reusePlan.shouldRecycle) {
        const fresh = await chrome.tabs.create({ url, active, windowId });
        if (fresh.id !== undefined) {
          const gid = await ensureAgentTabGroup(fresh.id);
          await markTabNonDiscardable(fresh.id);
          recordTabUsage(fresh.id, { markOwned: true, resetNav: true });
          if (url !== 'about:blank') await waitForTabLoad(fresh.id);
          const refreshed = await assertSafeRedirectDestination(fresh.id, 'remove');
          await closeTabsSafely([reusePlan.tab.id]);
          return { tab: refreshed, recycledFromTabId: reusePlan.tab.id, agentGroupId: gid };
        }
        return { tab: fresh, agentGroupId: existingGroupId };
      }

      await chrome.tabs.update(reusePlan.tab.id, { url, active });
      await markTabNonDiscardable(reusePlan.tab.id);
      recordTabUsage(reusePlan.tab.id, { incrementNav: true, markOwned: reusePlan.tab.agentOwned });
      if (url !== 'about:blank') await waitForTabLoad(reusePlan.tab.id);
      const refreshed = await assertSafeRedirectDestination(reusePlan.tab.id, 'back');
      return { tab: refreshed, reused: true, agentGroupId: existingGroupId };
    }
  }

  const created = await chrome.tabs.create({ url, active, windowId });
  if (created.id !== undefined) {
    const gid = await ensureAgentTabGroup(created.id);
    await markTabNonDiscardable(created.id);
    recordTabUsage(created.id, { markOwned: true, resetNav: url !== 'about:blank' });
    if (url !== 'about:blank') {
      await waitForTabLoad(created.id);
    }
    const refreshed = await assertSafeRedirectDestination(created.id, 'remove');
    return { tab: refreshed, agentGroupId: gid };
  }
  return { tab: created, agentGroupId: existingGroupId };
}

export interface AcquiredTabResult {
  tab: chrome.tabs.Tab;
  strategy: TabAcquisitionStrategy;
  reason: string;
  clonedFromTabId?: number;
  agentGroupId: number | null;
}

export async function acquireTabIntoAgentGroup(
  sourceTabId: number,
  options: { forceStrategy?: 'clone' | 'adopt'; active?: boolean } = {}
): Promise<AcquiredTabResult> {
  const sourceTab = await chrome.tabs.get(sourceTabId);
  const { inGroup, agentGroupId } = await isTabInAgentGroup(sourceTab);

  if (inGroup && sourceTab.id !== undefined) {
    await markTabNonDiscardable(sourceTab.id);
    await setWorkingTabId(sourceTab.id);
    recordTabUsage(sourceTab.id);
    return {
      tab: sourceTab,
      strategy: 'already_in_group',
      reason: 'Aba ja pertence ao grupo HubAgy.',
      agentGroupId
    };
  }

  // Se ja existe clone vivo dessa mesma URL dentro do grupo HubAgy, reaproveita sem duplicar.
  if (options.forceStrategy !== 'adopt') {
    const existingClone = await resolveMappedCloneTab(sourceTabId);
    if (existingClone?.id !== undefined) {
      await setWorkingTabId(existingClone.id);
      recordTabUsage(existingClone.id);
      const cloneGroup = await isTabInAgentGroup(existingClone);
      return {
        tab: existingClone,
        strategy: 'already_in_group',
        reason: 'Reutilizando aba clonada existente no grupo HubAgy para a mesma URL.',
        clonedFromTabId: sourceTabId,
        agentGroupId: cloneGroup.agentGroupId
      };
    }
  }

  const rawUrl = String(sourceTab.url || '').trim();
  const check = validateSafeWebUrl(rawUrl);
  if (!check.allowed) {
    throw new Error(check.reason || 'Aba atual nao pode ser trazida para o grupo HubAgy.');
  }

  const { hostname } = parseUrlTarget(rawUrl);
  const probe = options.forceStrategy ? null : await probeTabLocalState(sourceTabId);
  const decision = decideTabAcquisitionStrategy({
    inAgentGroup: false,
    hostname,
    probe,
    audible: Boolean(sourceTab.audible),
    forceStrategy: options.forceStrategy
  });

  if (decision.strategy === 'adopt') {
    const gid = await ensureAgentTabGroup(sourceTabId);
    await markTabNonDiscardable(sourceTabId);
    recordTabUsage(sourceTabId, { markOwned: false });
    await setWorkingTabId(sourceTabId);
    const refreshed = await chrome.tabs.get(sourceTabId);
    return {
      tab: refreshed,
      strategy: 'adopt',
      reason: decision.reason,
      agentGroupId: gid
    };
  }

  const opened = await openOrReuseGroupTab({
    url: rawUrl,
    active: options.active === true,
    windowId: sourceTab.windowId,
    excludeWorkingTab: false
  });
  if (opened.tab.id !== undefined) {
    clonedTabRedirectMap.set(sourceTabId, {
      targetTabId: opened.tab.id,
      sourceUrl: rawUrl,
      createdAt: Date.now()
    });
    await setWorkingTabId(opened.tab.id);
  }
  return {
    tab: opened.tab,
    strategy: 'clone',
    reason: decision.reason,
    clonedFromTabId: sourceTabId,
    agentGroupId: opened.agentGroupId
  };
}

export interface AgentGroupStatus {
  agentGroupId: number | null;
  workingTabId: number | null;
  activeTab: {
    id?: number;
    title: string;
    url: string;
    inAgentGroup: boolean;
    shareable: boolean;
  } | null;
  groupTabs: Array<{
    id: number;
    title: string;
    url: string;
    active: boolean;
    isWorking: boolean;
    agentOwned: boolean;
  }>;
}

export async function getAgentGroupStatus(): Promise<AgentGroupStatus> {
  const settings = await getSettings();
  const session = await getSessionState();
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const { agentGroupId, tabs: groupTabs } = await getAgentGroupTabsInWindow(activeTab?.windowId);

  const isShareable = (url?: string): boolean => {
    if (!url) return false;
    const { protocol, hostname } = parseUrlTarget(url);
    if (!protocol || !/^https?:$/i.test(protocol)) return false;
    if (PROTECTED_PROTOCOLS.includes(protocol)) return false;
    if (hostname && isHardBlockedHost(hostname)) return false;
    return !settings.policy.rules.some(
      (r) => r.action === 'block' && matchDomainPattern(hostname, r.pattern)
    );
  };

  let resolvedWorkingId = session.workingTabId;
  if (resolvedWorkingId !== null && !groupTabs.some((t) => t.id === resolvedWorkingId)) {
    resolvedWorkingId = selectFallbackGroupTabId(buildTabPoolCandidates(groupTabs), null);
    await setWorkingTabId(resolvedWorkingId);
  }

  const activeInGroup = Boolean(
    activeTab && agentGroupId !== null && activeTab.groupId !== undefined && activeTab.groupId === agentGroupId
  );

  return {
    agentGroupId,
    workingTabId: resolvedWorkingId,
    activeTab: activeTab
      ? {
          id: activeTab.id,
          title: activeTab.title || activeTab.url || 'Aba atual',
          url: activeTab.url || '',
          inAgentGroup: activeInGroup,
          shareable: isShareable(activeTab.url)
        }
      : null,
    groupTabs: groupTabs
      .filter((t): t is chrome.tabs.Tab & { id: number } => t.id !== undefined)
      .map((t) => ({
        id: t.id,
        title: t.title || t.url || 'Aba sem titulo',
        url: t.url || '',
        active: Boolean(t.active),
        isWorking: t.id === resolvedWorkingId,
        agentOwned: tabUsageMap.get(t.id)?.agentOwned ?? true
      }))
  };
}

export async function prepareTurnTab(params: {
  sourceTabId?: number;
  promptText: string;
  shareActiveTab: boolean;
  forceStrategy?: 'clone' | 'adopt';
}): Promise<{
  mode: 'in_group' | 'cloned' | 'adopted' | 'external_task';
  reason?: string;
  clonedFromTabId?: number;
  workingTab: { id: number; title: string; url: string } | null;
  groupStatus: AgentGroupStatus;
}> {
  const { sourceTabId, promptText, shareActiveTab, forceStrategy } = params;

  if (sourceTabId !== undefined) {
    try {
      const sourceTab = await chrome.tabs.get(sourceTabId);
      const { inGroup } = await isTabInAgentGroup(sourceTab);
      if (inGroup && sourceTab.id !== undefined) {
        await setWorkingTabId(sourceTab.id);
        recordTabUsage(sourceTab.id);
        const groupStatus = await getAgentGroupStatus();
        return {
          mode: 'in_group',
          workingTab: {
            id: sourceTab.id,
            title: sourceTab.title || sourceTab.url || '',
            url: sourceTab.url || ''
          },
          groupStatus
        };
      }

      if (shareActiveTab && sourceTab.url && validateSafeWebUrl(sourceTab.url).allowed) {
        const targetsCurrent = Boolean(forceStrategy) || promptLikelyTargetsCurrentPage(promptText, sourceTab.url);
        if (targetsCurrent) {
          const acquired = await acquireTabIntoAgentGroup(sourceTabId, {
            forceStrategy,
            active: false
          });
          const groupStatus = await getAgentGroupStatus();
          return {
            mode:
              acquired.strategy === 'clone'
                ? 'cloned'
                : acquired.strategy === 'adopt'
                  ? 'adopted'
                  : 'in_group',
            reason: acquired.reason,
            clonedFromTabId: acquired.clonedFromTabId,
            workingTab:
              acquired.tab.id !== undefined
                ? {
                    id: acquired.tab.id,
                    title: acquired.tab.title || acquired.tab.url || '',
                    url: acquired.tab.url || ''
                  }
                : null,
            groupStatus
          };
        }
      }
    } catch {
      // Se falhar ao inspecionar a aba de origem, segue como tarefa externa no grupo.
    }
  }

  const groupStatus = await getAgentGroupStatus();
  const existingWorking =
    groupStatus.workingTabId !== null
      ? groupStatus.groupTabs.find((t) => t.id === groupStatus.workingTabId) || null
      : null;

  return {
    mode: 'external_task',
    workingTab: existingWorking
      ? { id: existingWorking.id, title: existingWorking.title, url: existingWorking.url }
      : null,
    groupStatus
  };
}

export async function manageAgentGroup(
  action: 'ungroup' | 'close_agent_tabs'
): Promise<{ closedCount: number; ungroupedCount: number; groupStatus: AgentGroupStatus }> {
  const { tabs: groupTabs } = await getAgentGroupTabsInWindow();
  let closedCount = 0;
  let ungroupedCount = 0;

  if (action === 'close_agent_tabs') {
    const ownedIds = groupTabs
      .filter((t): t is chrome.tabs.Tab & { id: number } => t.id !== undefined && (tabUsageMap.get(t.id)?.agentOwned ?? true))
      .map((t) => t.id);
    const adoptedIds = groupTabs
      .filter((t): t is chrome.tabs.Tab & { id: number } => t.id !== undefined && tabUsageMap.get(t.id)?.agentOwned === false)
      .map((t) => t.id);

    if (ownedIds.length > 0) {
      const closed = await closeTabsSafely(ownedIds);
      closedCount = closed.length;
    }
    if (adoptedIds.length > 0) {
      try {
        await chrome.tabs.ungroup(adoptedIds as [number, ...number[]]);
        ungroupedCount = adoptedIds.length;
      } catch {
        // ignore
      }
    }
  } else {
    const allIds = groupTabs
      .map((t) => t.id)
      .filter((id): id is number => id !== undefined);
    for (const id of allIds) {
      await detachDebugger(id);
    }
    if (allIds.length > 0) {
      try {
        await chrome.tabs.ungroup(allIds as [number, ...number[]]);
        ungroupedCount = allIds.length;
      } catch {
        // ignore
      }
    }
  }

  resetConversationTabBinding();
  const next = await updateSessionState({ tabGroupId: null, workingTabId: null });
  notifySidePanel('SESSION_UPDATED', next);
  const groupStatus = await getAgentGroupStatus();
  return { closedCount, ungroupedCount, groupStatus };
}

export async function pinWorkingTab(tabId: number): Promise<AgentGroupStatus> {
  const tab = await chrome.tabs.get(tabId);
  const { inGroup } = await isTabInAgentGroup(tab);
  if (!inGroup) {
    await ensureAgentTabGroup(tabId);
  }
  await setWorkingTabId(tabId);
  recordTabUsage(tabId);
  return await getAgentGroupStatus();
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
  // Puxa o foco para a aba apenas quando o usuario precisa aprovar manualmente uma acao.
  if (tabId !== undefined || approval.url) {
    void focusTabInBrowser(tabId, approval.url).catch(() => {});
  }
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
      targetTab = await resolveTargetTab(requestedTabId, toolName);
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
    let clonedFromTabId: number | undefined;

    // Garante isolamento estrito no grupo HubAgy para ferramentas de leitura/interacao.
    if (
      targetTab?.id !== undefined &&
      (toolName === 'read_page' ||
        toolName === 'get_page_text' ||
        toolName === 'screenshot' ||
        toolName === 'computer' ||
        toolName === 'form_input')
    ) {
      const { inGroup } = await isTabInAgentGroup(targetTab);
      if (inGroup) {
        await setWorkingTabId(targetTab.id);
      } else {
        const acquired = await acquireTabIntoAgentGroup(targetTab.id, { active: false });
        targetTab = acquired.tab;
        clonedFromTabId = acquired.clonedFromTabId;
      }
    }

    switch (toolName) {
      case 'tabs_context': {
        const currentWindowOnly = rawArgs.currentWindowOnly !== false;
        const includeAllTabs = rawArgs.includeAllTabs === true;
        const session = await getSessionState();
        const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const targetWindowId = activeTab?.windowId;
        const resolvedAgentGroupId =
          targetWindowId !== undefined
            ? await findExistingAgentGroupId(targetWindowId)
            : session.tabGroupId;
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
          workingTabId: session.workingTabId,
          tabs: visibleTabs.map((t) => {
            const groupTitle = t.groupId !== undefined && t.groupId >= 0 ? groupMap.get(t.groupId)?.title : '';
            const inAgentGroup =
              (resolvedAgentGroupId !== null && t.groupId === resolvedAgentGroupId) ||
              groupTitle === AGENT_TAB_GROUP_TITLE;
            return {
              id: t.id,
              title: t.title,
              url: t.url,
              active: t.active,
              inAgentGroup,
              isWorkingTab: t.id !== undefined && t.id === session.workingTabId,
              groupId: t.groupId,
              group: t.groupId !== undefined && t.groupId >= 0 ? groupMap.get(t.groupId) || null : null
            };
          })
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
        // Silencioso em segundo plano por padrao: so puxa foco se explicitamente active: true.
        const active = rawArgs.active === true;
        const shouldGroup = rawArgs.group !== false;
        const forceReuse = rawArgs.reuse === true;

        if (shouldGroup) {
          const opened = await openOrReuseGroupTab({
            url,
            active,
            forceReuse,
            excludeWorkingTab: !forceReuse
          });
          if (opened.tab.id !== undefined) {
            await setWorkingTabId(opened.tab.id);
          }
          result = {
            id: opened.tab.id,
            tabId: opened.tab.id,
            url: opened.tab.url,
            title: opened.tab.title,
            inAgentGroup: true,
            agentGroupId: opened.agentGroupId,
            active: Boolean(opened.tab.active),
            ...(opened.reused ? { reused: true } : {}),
            ...(opened.recycledFromTabId !== undefined ? { recycledFromTabId: opened.recycledFromTabId } : {})
          };
          break;
        }

        const tab = await chrome.tabs.create({ url, active });
        if (tab.id !== undefined) {
          recordTabUsage(tab.id, { markOwned: true, resetNav: url !== 'about:blank' });
          if (url !== 'about:blank') {
            await waitForTabLoad(tab.id);
          }
          const refreshed = await assertSafeRedirectDestination(tab.id, 'remove');
          result = { id: refreshed.id, tabId: refreshed.id, url: refreshed.url, title: refreshed.title };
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
        let tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        const action = typeof rawArgs.action === 'string' ? rawArgs.action : 'goto';
        const { inGroup } = await isTabInAgentGroup(tab);

        if (action === 'goto') {
          const rawUrl = String(rawArgs.url || '').trim();
          const check = validateSafeWebUrl(rawUrl);
          if (!check.allowed) throw new Error(check.reason || 'URL bloqueada.');
          const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;

          // Se a aba alvo estiver fora do grupo HubAgy, nunca sobrescreve a aba do usuario:
          // abre ou reutiliza uma aba silenciosa dentro do grupo HubAgy diretamente no destino.
          if (!inGroup) {
            const opened = await openOrReuseGroupTab({
              url: normalized,
              active: false,
              windowId: tab.windowId,
              excludeWorkingTab: false
            });
            if (opened.tab.id !== undefined) {
              await setWorkingTabId(opened.tab.id);
            }
            result = {
              id: opened.tab.id,
              tabId: opened.tab.id,
              url: opened.tab.url,
              title: opened.tab.title,
              inAgentGroup: true,
              agentGroupId: opened.agentGroupId,
              ...(opened.reused ? { reused: true } : {})
            };
            break;
          }

          const stats = recordTabUsage(tab.id, { incrementNav: true });
          await setWorkingTabId(tab.id);

          // Recicla aba operaria do agente periodicamente para evitar vazamento de memoria em rotinas de 24h.
          if (stats.agentOwned && !tab.pinned && stats.navCount >= RECYCLE_TAB_AFTER_NAVIGATIONS) {
            const fresh = await chrome.tabs.create({
              url: normalized,
              active: Boolean(tab.active),
              windowId: tab.windowId
            });
            if (fresh.id !== undefined) {
              await ensureAgentTabGroup(fresh.id);
              await setWorkingTabId(fresh.id);
              recordTabUsage(fresh.id, { markOwned: true, resetNav: true });
              await waitForTabLoad(fresh.id);
              const refreshed = await assertSafeRedirectDestination(fresh.id, 'remove');
              await closeTabsSafely([tab.id]);
              result = {
                id: refreshed.id,
                tabId: refreshed.id,
                url: refreshed.url,
                title: refreshed.title,
                inAgentGroup: true,
                recycledFromTabId: tab.id
              };
              break;
            }
          }

          await chrome.tabs.update(tab.id, { url: normalized });
        } else {
          if (!inGroup) {
            const acquired = await acquireTabIntoAgentGroup(tab.id, { active: false });
            tab = acquired.tab;
            clonedFromTabId = acquired.clonedFromTabId;
          }
          if (tab.id === undefined) throw new Error('Tab invalida.');
          await setWorkingTabId(tab.id);
          if (action === 'back') {
            await chrome.tabs.goBack(tab.id);
            recordTabUsage(tab.id);
          } else if (action === 'forward') {
            await chrome.tabs.goForward(tab.id);
            recordTabUsage(tab.id);
          } else if (action === 'reload') {
            await chrome.tabs.reload(tab.id);
            recordTabUsage(tab.id);
          }
        }

        await waitForTabLoad(tab.id);
        const updated = await assertSafeRedirectDestination(tab.id, 'back');
        result = {
          id: updated.id,
          tabId: updated.id,
          url: updated.url,
          title: updated.title,
          inAgentGroup: true,
          ...(clonedFromTabId !== undefined ? { clonedFromTabId } : {})
        };
        break;
      }

      case 'read_page': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        recordTabUsage(tab.id);
        const pageData = await sendToTab<Record<string, unknown>>(tab.id, {
          type: 'READ_PAGE',
          interactiveOnly: Boolean(rawArgs.interactiveOnly),
          inViewportOnly: Boolean(rawArgs.inViewportOnly),
          query: typeof rawArgs.query === 'string' ? rawArgs.query.trim() : undefined,
          maxElements: Number(rawArgs.maxElements || 220)
        });
        result = {
          ...(pageData && typeof pageData === 'object' ? pageData : { data: pageData }),
          tabId: tab.id,
          inAgentGroup: true,
          ...(clonedFromTabId !== undefined ? { clonedFromTabId } : {})
        };
        break;
      }

      case 'get_page_text': {
        const tab = targetTab!;
        if (tab.id === undefined) throw new Error('Tab invalida.');
        recordTabUsage(tab.id);
        const textData = await sendToTab<Record<string, unknown>>(tab.id, {
          type: 'GET_PAGE_TEXT',
          maxChars: Number(rawArgs.maxChars || 15000)
        });
        result = {
          ...(textData && typeof textData === 'object' ? textData : { text: textData }),
          tabId: tab.id,
          inAgentGroup: true,
          ...(clonedFromTabId !== undefined ? { clonedFromTabId } : {})
        };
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
          inAgentGroup: true,
          ...(clonedFromTabId !== undefined ? { clonedFromTabId } : {}),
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
          const scrollRes = await sendToTab<Record<string, unknown>>(tab.id, {
            type: 'SCROLL_BY',
            deltaX,
            deltaY,
            refId: typeof rawArgs.refId === 'string' ? rawArgs.refId.trim() : undefined,
            x,
            y
          });
          result = {
            ...(scrollRes && typeof scrollRes === 'object' ? scrollRes : { ok: true }),
            tabId: tab.id,
            inAgentGroup: true,
            ...(clonedFromTabId !== undefined ? { clonedFromTabId } : {})
          };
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

        chrome.tabs.sendMessage(tab.id, { type: 'SHOW_INDICATOR', label: `HubAgy: ${String(rawArgs.action)}` }).catch(() => {});
        try {
          let compRes: Record<string, unknown>;
          try {
            compRes = await runComputerAction(tab.id, {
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
              compRes = await sendToTab<Record<string, unknown>>(tab.id, {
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
          result = {
            ...(compRes && typeof compRes === 'object' ? compRes : { ok: true }),
            tabId: tab.id,
            inAgentGroup: true,
            ...(clonedFromTabId !== undefined ? { clonedFromTabId } : {})
          };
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

        chrome.tabs.sendMessage(tab.id, { type: 'SHOW_INDICATOR', label: 'HubAgy: preenchendo campo' }).catch(() => {});
        try {
          const formRes = await sendToTab<Record<string, unknown>>(tab.id, {
            type: 'FORM_INPUT',
            refId,
            value: rawArgs.value,
            submit: Boolean(rawArgs.submit)
          });
          result = {
            ...(formRes && typeof formRes === 'object' ? formRes : { ok: true }),
            tabId: tab.id,
            inAgentGroup: true,
            ...(clonedFromTabId !== undefined ? { clonedFromTabId } : {})
          };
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
