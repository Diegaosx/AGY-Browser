import { AGY_TOOLS, type PainelAgyConfig } from '@agy-browser/shared';

export interface PainelModel {
  id: string;
  description?: string;
  is_default?: boolean;
}

export interface AgentStepCallbacks {
  onStepText: (text: string) => void;
  onToolStart: (tool: string, args: Record<string, unknown>) => void;
  onToolResult: (tool: string, ok: boolean, summary: string) => void;
  executeTool: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  signal: AbortSignal;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://ctrl.hubagy.com';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export async function fetchPainelModels(baseUrl: string, apiToken: string): Promise<PainelModel[]> {
  const url = `${normalizeBaseUrl(baseUrl)}/api/v1/models`;
  const headers: Record<string, string> = {};
  if (apiToken.trim()) {
    headers['x-api-key'] = apiToken.trim();
    headers['Authorization'] = `Bearer ${apiToken.trim()}`;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`Painel AGY retornou HTTP ${res.status}`);
  }
  const json = (await res.json()) as { data?: PainelModel[] };
  return Array.isArray(json.data) ? json.data : [];
}

function buildAgentSystemPrompt(): string {
  const toolCatalog = AGY_TOOLS.map((t) => {
    const props = JSON.stringify(t.inputSchema.properties);
    return `- ${t.name} [${t.risk}]: ${t.description} Params: ${props}`;
  }).join('\n');

  return [
    'Voce e o agente AGY Browser operando diretamente dentro do navegador real do usuario.',
    'Responda em Portugues do Brasil de forma objetiva e sem emojis.',
    '',
    'FERRAMENTAS DISPONIVEIS:',
    toolCatalog,
    '',
    'PROTOCOLO DE EXECUCAO:',
    '1. Sempre que precisar inspecionar ou agir no navegador, responda com UM bloco JSON no formato exato:',
    '<tool_call>{"tool":"nome_da_ferramenta","args":{"param":"valor"}}</tool_call>',
    '2. Antes de clicar ou preencher formularios com computer/form_input, use read_page para obter os refId atualizados (e1, e2...).',
    '3. Nunca invente resultados de paginas que voce nao leu. Aguarde o retorno em <tool_result>.',
    '4. Quando concluir a tarefa ou responder ao usuario sem precisar de mais ferramentas, responda diretamente em texto limpo sem <tool_call>.'
  ].join('\n');
}

function parseToolCall(text: string): { tool: string; args: Record<string, unknown> } | null {
  const tagMatch = text.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i);
  const candidate = tagMatch ? tagMatch[1] : null;
  if (!candidate) return null;

  try {
    const parsed = JSON.parse(candidate) as { tool?: unknown; args?: unknown };
    if (typeof parsed.tool !== 'string' || !parsed.tool.trim()) return null;
    const args =
      parsed.args && typeof parsed.args === 'object' && !Array.isArray(parsed.args)
        ? (parsed.args as Record<string, unknown>)
        : {};
    return { tool: parsed.tool.trim(), args };
  } catch {
    return null;
  }
}

function stripToolCall(text: string): string {
  return text.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '').trim();
}

function compactObservation(result: unknown): string {
  if (result && typeof result === 'object' && 'dataUrl' in result) {
    const copy = { ...(result as Record<string, unknown>) };
    copy.dataUrl = '[screenshot PNG capturada]';
    return JSON.stringify(copy).slice(0, 12000);
  }
  const str = typeof result === 'string' ? result : JSON.stringify(result);
  return str.slice(0, 12000);
}

async function callPainelChat(
  config: PainelAgyConfig,
  messages: ChatMessage[],
  signal: AbortSignal
): Promise<string> {
  const token = config.apiToken.trim();
  if (!token) {
    throw new Error('Configure seu Token do Painel AGY na aba "Painel AGY" antes de executar.');
  }

  const endpoint = `${normalizeBaseUrl(config.baseUrl)}/api/v1/chat/completions`;
  const response = await fetch(endpoint, {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': token,
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      model: config.selectedModel || 'gemini-3.8-flash',
      stream: false,
      messages
    })
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Erro Painel AGY (${response.status}): ${errText.slice(0, 300)}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };

  if (payload.error?.message) {
    throw new Error(payload.error.message);
  }

  return payload.choices?.[0]?.message?.content || '';
}

export async function runPainelAgyAgentLoop(
  config: PainelAgyConfig,
  userPrompt: string,
  callbacks: AgentStepCallbacks,
  maxSteps = 14
): Promise<string> {
  const messages: ChatMessage[] = [
    { role: 'system', content: buildAgentSystemPrompt() },
    { role: 'user', content: userPrompt }
  ];

  for (let step = 0; step < maxSteps; step++) {
    if (callbacks.signal.aborted) {
      throw new Error('Execucao interrompida pelo usuario.');
    }

    const assistantText = await callPainelChat(config, messages, callbacks.signal);
    const call = parseToolCall(assistantText);

    if (!call) {
      const cleanFinal = assistantText.trim() || 'Tarefa concluida.';
      callbacks.onStepText(cleanFinal);
      return cleanFinal;
    }

    const thoughtText = stripToolCall(assistantText);
    if (thoughtText) {
      callbacks.onStepText(thoughtText);
    }

    messages.push({ role: 'assistant', content: assistantText });
    callbacks.onToolStart(call.tool, call.args);

    try {
      const result = await callbacks.executeTool(call.tool, call.args);
      const obs = compactObservation(result);
      callbacks.onToolResult(call.tool, true, obs.slice(0, 240));
      messages.push({
        role: 'user',
        content: `<tool_result tool="${call.tool}" status="ok">\n${obs}\n</tool_result>`
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      callbacks.onToolResult(call.tool, false, errMsg);
      messages.push({
        role: 'user',
        content: `<tool_result tool="${call.tool}" status="error">\n${errMsg}\n</tool_result>`
      });
    }
  }

  return 'Limite maximo de passos atingido para esta tarefa.';
}
