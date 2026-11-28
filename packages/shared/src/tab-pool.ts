export const AGENT_TAB_GROUP_TITLE = 'AGY Browser';
export const MAX_AGENT_GROUP_TABS = 3;
export const RECYCLE_TAB_AFTER_NAVIGATIONS = 20;

export interface TabPoolCandidate {
  id: number;
  active: boolean;
  lastUsedAt: number;
  navCount: number;
  agentOwned: boolean;
}

export interface TabGroupSummary {
  id: number;
  title?: string;
}

/**
 * Selects the canonical existing agent group id in a window so reloads or
 * restarts never spawn duplicate "AGY Browser" tab groups.
 */
export function selectExistingAgentGroupId(
  groups: TabGroupSummary[],
  preferredGroupId: number | null,
  groupTitle = AGENT_TAB_GROUP_TITLE
): number | null {
  const matching = groups.filter((g) => (g.title || '').trim() === groupTitle);
  if (matching.length === 0) return null;

  if (preferredGroupId !== null) {
    const preferred = matching.find((g) => g.id === preferredGroupId);
    if (preferred) return preferred.id;
  }

  return matching[0].id;
}

/**
 * Chooses which tab inside the managed pool should be reused (or recycled)
 * when the pool reaches capacity or explicit reuse is requested.
 */
export function pickWorkerTabForReuse(
  candidates: TabPoolCandidate[],
  options: { forceReuse?: boolean; maxTabs?: number } = {}
): { tab: TabPoolCandidate; shouldRecycle: boolean } | null {
  const maxTabs = options.maxTabs ?? MAX_AGENT_GROUP_TABS;
  if (candidates.length === 0) return null;

  const atCapacity = candidates.length >= maxTabs;
  if (!options.forceReuse && !atCapacity) {
    return null;
  }

  // Prefer reusing agent-owned idle tabs before touching user-opened tabs, oldest first.
  const sorted = [...candidates].sort((a, b) => {
    if (a.agentOwned !== b.agentOwned) return a.agentOwned ? -1 : 1;
    if (a.active !== b.active) return a.active ? 1 : -1;
    return a.lastUsedAt - b.lastUsedAt;
  });

  const chosen = sorted[0];
  return {
    tab: chosen,
    shouldRecycle: chosen.agentOwned && chosen.navCount >= RECYCLE_TAB_AFTER_NAVIGATIONS
  };
}
