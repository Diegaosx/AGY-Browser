export interface AgentStepRecord {
  step: number;
  tool: string;
  url?: string;
  title?: string;
  action?: string;
  ok: boolean;
  mutating: boolean;
}

export interface LoopProgressEvaluation {
  state: 'ok' | 'nudge' | 'abort';
  reason: string;
  guidance: string;
  consecutiveReadOnlySteps: number;
  maxUrlRevisitsWithoutMutation: number;
}

const CONTINUATION_REGEX =
  /^(continuar(?:\s+tarefa)?|continue(?:\s+task)?|prosseguir|pode\s+continuar|segue|seguir|retomar(?:\s+tarefa)?|va\s+em\s+frente|tente\s+novamente|tenta\s+de\s+novo)[.!?\s]*$/i;

/**
 * Remove linhas de cabecalho de contexto injetadas automaticamente pela extensao
 * (ex: "[Grupo HubAgy ativo: ...]", "[Contexto da aba ativa atual: ...]")
 * para inspecionar o texto real digitado pelo usuario.
 */
export function stripInjectedContextHeaders(text: string): string {
  const lines = String(text || '').split(/\r?\n/);
  const kept: string[] = [];
  let inHeaderPrefix = true;
  for (const line of lines) {
    const trimmed = line.trim();
    if (inHeaderPrefix) {
      if (!trimmed) continue;
      if (
        /^\[(Grupo HubAgy|Aba de trabalho|Isolamento ativo|Outra aba no grupo|Escopo de abas|Contexto da aba|Guia adicional|Inteligencia Personalizada|Imagem anexada)/i.test(
          trimmed
        )
      ) {
        continue;
      }
      inHeaderPrefix = false;
    }
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/**
 * Detecta se a mensagem do usuario e apenas um comando curto de continuacao
 * (ex: "Continuar tarefa", "continuar") que NAO deve sobrescrever o objetivo original.
 */
export function isContinuationPrompt(text: string): boolean {
  const cleaned = stripInjectedContextHeaders(text);
  if (!cleaned) return false;
  return CONTINUATION_REGEX.test(cleaned);
}

/**
 * Normaliza URL removendo fragmento (#...) e barra final redundante para detectar revisitas.
 */
export function normalizeUrlForLoopCheck(rawUrl?: string): string {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  try {
    const u = new URL(input);
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.origin}${pathname}${u.search}`.toLowerCase();
  } catch {
    return input.toLowerCase();
  }
}

/**
 * Classifica se uma chamada de ferramenta representa acao de mudanca/progresso real
 * na pagina (clique, preenchimento, fechamento) ou apenas inspecao/leitura.
 */
export function isMutatingToolAction(tool: string, args?: Record<string, unknown>): boolean {
  if (tool === 'form_input' || tool === 'tabs_close') return true;
  if (tool === 'computer') {
    const action = typeof args?.action === 'string' ? args.action.toLowerCase() : '';
    return action !== 'scroll' && action !== 'hover';
  }
  return false;
}

/**
 * Extrai resumo estruturado compacto de um <tool_result> antigo para preservar memoria
 * das paginas visitadas e resultados sem estourar a janela de contexto.
 */
export function summarizeCompactToolResult(rawContent: string): string {
  const text = String(rawContent || '');
  const headerMatch = text.match(/^<tool_result\s+tool="([^"]+)"\s+status="([^"]+)">/i);
  const tool = headerMatch?.[1] || 'tool';
  const status = headerMatch?.[2] || 'ok';
  const firstLine = text.split('\n')[0] || `<tool_result tool="${tool}" status="${status}">`;

  const inner = text
    .replace(/^<tool_result[^>]*>\s*/i, '')
    .replace(/<\/tool_result>\s*$/i, '')
    .replace(/<\/?untrusted_page_data>/gi, '')
    .trim();

  if (status !== 'ok') {
    const errSnippet = inner.replace(/\s+/g, ' ').slice(0, 220);
    return `${firstLine}\n[resumo] erro: ${errSnippet}\n</tool_result>`;
  }

  try {
    const parsed = JSON.parse(inner) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof parsed.tabId === 'number') parts.push(`tabId=${parsed.tabId}`);
    else if (typeof parsed.id === 'number') parts.push(`tabId=${parsed.id}`);
    if (typeof parsed.url === 'string' && parsed.url) parts.push(`url="${parsed.url.slice(0, 140)}"`);
    if (typeof parsed.title === 'string' && parsed.title) parts.push(`titulo="${parsed.title.slice(0, 90)}"`);
    if (typeof parsed.action === 'string' && parsed.action) parts.push(`action=${parsed.action}`);
    if (typeof parsed.elementCount === 'number') {
      parts.push(`elementos=${parsed.elementCount}${parsed.truncated ? ' (truncado)' : ''}`);
    }
    if (typeof parsed.text === 'string' && parsed.text.trim()) {
      const textPreview = parsed.text.replace(/\s+/g, ' ').trim().slice(0, 180);
      parts.push(`trecho="${textPreview}"`);
    } else if (Array.isArray(parsed.elements) && parsed.elements.length > 0) {
      const sample = parsed.elements
        .slice(0, 6)
        .map((el) => {
          if (!el || typeof el !== 'object') return '';
          const rec = el as Record<string, unknown>;
          const label = String(rec.text || rec.ariaLabel || rec.name || rec.placeholder || '').trim();
          return label ? label.slice(0, 32) : '';
        })
        .filter(Boolean)
        .join(', ');
      if (sample) parts.push(`controles=[${sample}]`);
    }
    if (parsed.ok === true && parts.length === 0) {
      parts.push('ok=true');
    }
    const summary = parts.length > 0 ? parts.join(' | ') : inner.replace(/\s+/g, ' ').slice(0, 180);
    return `${firstLine}\n[resumo historico] ${summary}\n</tool_result>`;
  } catch {
    const fallback = inner.replace(/\s+/g, ' ').slice(0, 200);
    return `${firstLine}\n[resumo historico] ${fallback || 'ok'}\n</tool_result>`;
  }
}

/**
 * Avalia o historico de passos da rodada atual para detectar loops de leitura/navegacao
 * sem progresso real (como alternar em circulo entre as mesmas URLs chamando read_page/screenshot).
 */
export function evaluateLoopProgress(
  records: AgentStepRecord[],
  nudgesIssued = 0
): LoopProgressEvaluation {
  if (records.length === 0) {
    return {
      state: 'ok',
      reason: '',
      guidance: '',
      consecutiveReadOnlySteps: 0,
      maxUrlRevisitsWithoutMutation: 0
    };
  }

  // Encontra o ultimo passo que realizou uma mudanca bem-sucedida na pagina.
  let lastMutationIdx = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].mutating && records[i].ok) {
      lastMutationIdx = i;
      break;
    }
  }

  const sinceMutation = records.slice(lastMutationIdx + 1);
  const consecutiveReadOnlySteps = sinceMutation.length;

  // Conta revisitas por URL via navigate (ou leitura apos sair e voltar para a mesma URL) desde a ultima mutacao.
  const urlVisits = new Map<string, number>();
  let lastSeenUrl = '';
  for (const rec of sinceMutation) {
    const norm = normalizeUrlForLoopCheck(rec.url);
    if (!norm) continue;
    if (rec.tool === 'navigate' || norm !== lastSeenUrl) {
      urlVisits.set(norm, (urlVisits.get(norm) || 0) + 1);
      lastSeenUrl = norm;
    }
  }

  let maxUrlRevisitsWithoutMutation = 0;
  let mostRevisitedUrl = '';
  for (const [url, count] of urlVisits.entries()) {
    if (count > maxUrlRevisitsWithoutMutation) {
      maxUrlRevisitsWithoutMutation = count;
      mostRevisitedUrl = url;
    }
  }

  // Conta leituras redundantes na mesma URL atual.
  const latest = records[records.length - 1];
  const latestUrl = normalizeUrlForLoopCheck(latest.url);
  let sameUrlReadOps = 0;
  if (latestUrl) {
    for (let i = sinceMutation.length - 1; i >= 0; i--) {
      const r = sinceMutation[i];
      if (normalizeUrlForLoopCheck(r.url) !== latestUrl) break;
      if (!r.mutating && r.tool !== 'navigate') {
        sameUrlReadOps++;
      }
    }
  }

  // Hard circuit-breaker: aborta o loop antes de queimar 50 etapas e exige sintese ao usuario.
  if (
    consecutiveReadOnlySteps >= 10 ||
    maxUrlRevisitsWithoutMutation >= 3 ||
    (nudgesIssued >= 2 && consecutiveReadOnlySteps >= 7)
  ) {
    const reason =
      maxUrlRevisitsWithoutMutation >= 3
        ? `Navegacao repetida ${maxUrlRevisitsWithoutMutation}x em ${mostRevisitedUrl} sem nenhuma acao de alteracao.`
        : `${consecutiveReadOnlySteps} etapas consecutivas apenas de leitura/navegacao sem executar alteracao ou concluir.`;
    return {
      state: 'abort',
      reason,
      guidance:
        '[LIMITE ANTI-LOOP ATINGIDO] Pare de chamar ferramentas imediatamente e responda em texto claro ao usuario resumindo o que voce encontrou nas paginas visitadas, o que conseguiu alterar e exatamente qual configuracao/botao nao foi encontrado ou exige acao manual.',
      consecutiveReadOnlySteps,
      maxUrlRevisitsWithoutMutation
    };
  }

  // Soft nudge: avisa o modelo para agir ou concluir em vez de continuar rodando em circulo.
  if (
    consecutiveReadOnlySteps === 6 ||
    (maxUrlRevisitsWithoutMutation === 2 && latest.tool === 'navigate') ||
    sameUrlReadOps >= 4
  ) {
    const reason =
      maxUrlRevisitsWithoutMutation >= 2
        ? `Voce ja visitou ${mostRevisitedUrl} antes nesta mesma rodada sem fazer alteracoes.`
        : `Voce ja executou ${consecutiveReadOnlySteps} passos consecutivos apenas lendo/rolando sem agir.`;
    return {
      state: 'nudge',
      reason,
      guidance:
        `[ALERTA ANTI-LOOP] ${reason} NAO repita read_page, get_page_text, screenshot ou navigate em circulo nas mesmas paginas. Escolha UMA acao agora: (1) clique/altere o controle desejado usando os refId ja coletados, OU (2) encerre sem <tool_call> e explique objetivamente ao usuario o que voce viu na pagina e o que falta fazer.`,
      consecutiveReadOnlySteps,
      maxUrlRevisitsWithoutMutation
    };
  }

  return {
    state: 'ok',
    reason: '',
    guidance: '',
    consecutiveReadOnlySteps,
    maxUrlRevisitsWithoutMutation
  };
}

/**
 * Monta um resumo legivel das paginas visitadas e acoes executadas na rodada atual
 * para abastecer a chamada final de sintese ou fallback de relatorio.
 */
export function buildVisitedPagesMemoryBlock(records: AgentStepRecord[]): string {
  if (records.length === 0) return '';
  const pages = new Map<string, { url: string; title: string; visits: number; tools: Set<string> }>();
  const mutations: string[] = [];

  for (const r of records) {
    const norm = normalizeUrlForLoopCheck(r.url);
    if (norm && r.url) {
      const existing = pages.get(norm);
      if (existing) {
        existing.visits++;
        if (r.title && !existing.title) existing.title = r.title;
        existing.tools.add(r.tool);
      } else {
        pages.set(norm, {
          url: r.url,
          title: r.title || '',
          visits: 1,
          tools: new Set([r.tool])
        });
      }
    }
    if (r.mutating) {
      mutations.push(`${r.tool}${r.action ? `(${r.action})` : ''} [${r.ok ? 'ok' : 'erro'}]`);
    }
  }

  const lines: string[] = ['[RESUMO DE EXECUCAO DESTA RODADA]'];
  lines.push(`- Total de passos executados: ${records.length}`);
  if (mutations.length > 0) {
    lines.push(`- Acoes de alteracao executadas: ${mutations.join(', ')}`);
  } else {
    lines.push('- Acoes de alteracao executadas: nenhuma (apenas leitura/navegacao)');
  }
  if (pages.size > 0) {
    lines.push('- Paginas inspecionadas:');
    for (const p of Array.from(pages.values()).slice(0, 8)) {
      const titlePart = p.title ? ` ("${p.title.slice(0, 70)}")` : '';
      lines.push(`  * ${p.url}${titlePart} — ${p.visits}x [${Array.from(p.tools).join(', ')}]`);
    }
  }
  return lines.join('\n');
}
