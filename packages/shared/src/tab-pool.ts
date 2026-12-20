export const AGENT_TAB_GROUP_TITLE = 'HubAgy';
export const MAX_AGENT_GROUP_TABS = 4;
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

export type TabAcquisitionStrategy = 'already_in_group' | 'adopt' | 'clone';

export interface PageStateProbe {
  hasDirtyForm?: boolean;
  hasOpenModal?: boolean;
  hasUnsavedDraft?: boolean;
  hasActiveMedia?: boolean;
}

/**
 * Aplicacoes que quebram ou desconectam a sessao quando abertas em duas abas simultaneas,
 * ou editores ricos onde duplicar a URL perde estado em memoria.
 */
const SINGLE_SESSION_HOST_PATTERNS: string[] = [
  'web.whatsapp.com',
  'meet.google.com',
  'teams.microsoft.com',
  'teams.live.com',
  'web.telegram.org',
  'discord.com',
  'app.slack.com',
  'zoom.us',
  'mail.google.com',
  'outlook.live.com',
  'outlook.office.com',
  'docs.google.com',
  'figma.com',
  'canva.com',
  'miro.com'
];

export function isSingleSessionHost(hostname: string): boolean {
  const clean = String(hostname || '').trim().toLowerCase().replace(/^www\./, '');
  if (!clean) return false;
  return SINGLE_SESSION_HOST_PATTERNS.some(
    (pattern) => clean === pattern || clean.endsWith(`.${pattern}`)
  );
}

/**
 * Decide a estrategia hibrida inteligente ao trazer uma aba de fora para o dominio
 * do grupo HubAgy:
 * - Se ja esta no grupo: usa diretamente.
 * - Se for app de sessao unica, midia tocando ou tiver formulario/modal/rascunho local:
 *   move (adota) a propria aba para o grupo sem recarregar nem perder estado.
 * - Caso contrario: clona a URL em uma aba isolada no grupo em segundo plano,
 *   preservando a aba original do usuario intacta.
 */
export function decideTabAcquisitionStrategy(params: {
  inAgentGroup: boolean;
  hostname: string;
  probe?: PageStateProbe | null;
  audible?: boolean;
  forceStrategy?: 'clone' | 'adopt';
}): { strategy: TabAcquisitionStrategy; reason: string } {
  if (params.inAgentGroup) {
    return {
      strategy: 'already_in_group',
      reason: 'Aba ja pertence ao grupo HubAgy.'
    };
  }

  if (params.forceStrategy === 'adopt') {
    return {
      strategy: 'adopt',
      reason: 'Aba movida para o grupo HubAgy por solicitacao explicita.'
    };
  }

  if (params.forceStrategy === 'clone') {
    return {
      strategy: 'clone',
      reason: 'URL clonada em uma nova aba isolada dentro do grupo HubAgy.'
    };
  }

  if (isSingleSessionHost(params.hostname)) {
    return {
      strategy: 'adopt',
      reason: `Aplicacao de sessao unica ou editor detectado (${params.hostname}); movendo a aba para o grupo HubAgy sem duplicar.`
    };
  }

  if (params.audible || params.probe?.hasActiveMedia) {
    return {
      strategy: 'adopt',
      reason: 'Midia ativa detectada na aba; movendo para o grupo HubAgy sem duplicar audio/video.'
    };
  }

  if (params.probe?.hasDirtyForm || params.probe?.hasOpenModal || params.probe?.hasUnsavedDraft) {
    return {
      strategy: 'adopt',
      reason: 'Formulario preenchido, modal aberto ou rascunho local detectado; movendo a aba para o grupo HubAgy para preservar o estado.'
    };
  }

  return {
    strategy: 'clone',
    reason: 'Pagina segura para clonagem; abrindo a mesma URL em aba isolada no grupo HubAgy em segundo plano.'
  };
}

/**
 * Heuristica leve para decidir se um prompt enviado fora do grupo se refere a pagina
 * atual (e deve ser trazido/clonado ao grupo antes da execucao) ou se pede uma tarefa
 * externa independente (ex: pesquisar outro assunto ou abrir outro site).
 */
export function promptLikelyTargetsCurrentPage(prompt: string, currentUrl?: string): boolean {
  const text = String(prompt || '').trim().toLowerCase();
  if (!text) return true;

  // Referencia explicita a pagina/aba/video/tela atual sempre vence.
  if (
    /\b(esta pagina|essa pagina|nesta pagina|nessa pagina|esta aba|essa aba|nesta aba|nessa aba|pagina atual|aba atual|aqui|neste site|nesse site|esse video|este video|deste video|desse video|esta tela|essa tela|neste formulario|nesse formulario|preencha|mapeie|inspecione|resuma|analise)\b/i.test(
      text
    )
  ) {
    return true;
  }

  // Se o prompt contem uma URL explicita diferente da pagina atual, e tarefa externa.
  const urlMatch = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch && currentUrl) {
    try {
      const targetHost = new URL(urlMatch[0]).hostname.replace(/^www\./, '').toLowerCase();
      const curHost = new URL(currentUrl).hostname.replace(/^www\./, '').toLowerCase();
      if (targetHost && curHost && targetHost !== curHost) {
        return false;
      }
    } catch {
      // ignora URL malformada
    }
  } else if (urlMatch) {
    return false;
  }

  // Comandos explicitos de busca externa ou abertura de outro site.
  if (
    /\b(pesquise na web|pesquisa na web|pesquise no google|busque no google|procure no google|abra o site|abrir o site|va para o site|acesse o site|entre no site|abra a pagina|pesquise precos|pesquise sobre)\b/i.test(
      text
    )
  ) {
    return false;
  }

  return true;
}

/**
 * Selects the canonical existing agent group id in a window so reloads or
 * restarts never spawn duplicate "HubAgy" tab groups.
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
 * Seleciona a melhor aba de trabalho ja existente dentro do grupo HubAgy quando
 * nenhuma tabId explicita foi informada, evitando cair na aba externa do usuario.
 */
export function selectFallbackGroupTabId(
  candidates: TabPoolCandidate[],
  preferredWorkingTabId: number | null
): number | null {
  if (candidates.length === 0) return null;

  if (preferredWorkingTabId !== null) {
    const match = candidates.find((c) => c.id === preferredWorkingTabId);
    if (match) return match.id;
  }

  const sorted = [...candidates].sort((a, b) => {
    if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
    if (a.agentOwned !== b.agentOwned) return a.agentOwned ? -1 : 1;
    return b.id - a.id;
  });

  return sorted[0].id;
}

/**
 * Chooses which tab inside the managed pool should be reused (or recycled)
 * when the pool reaches capacity or explicit reuse is requested.
 */
export function pickWorkerTabForReuse(
  candidates: TabPoolCandidate[],
  options: { forceReuse?: boolean; maxTabs?: number; excludeTabIds?: number[] } = {}
): { tab: TabPoolCandidate; shouldRecycle: boolean } | null {
  const maxTabs = options.maxTabs ?? MAX_AGENT_GROUP_TABS;
  if (candidates.length === 0) return null;

  const atCapacity = candidates.length >= maxTabs;
  if (!options.forceReuse && !atCapacity) {
    return null;
  }

  const excluded = new Set(options.excludeTabIds || []);
  const eligible = candidates.filter((c) => !excluded.has(c.id));
  const pool = eligible.length > 0 ? eligible : candidates;

  // Prefer reusing agent-owned idle tabs before touching user-opened tabs, oldest first.
  const sorted = [...pool].sort((a, b) => {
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
