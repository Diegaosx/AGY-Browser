import {
  buildVisitedPagesMemoryBlock,
  evaluateLoopProgress,
  isMutatingToolAction,
  summarizeCompactToolResult,
  type AgentStepRecord,
  type PainelAgyConfig
} from '@agy-browser/shared';

export interface PainelModel {
  id: string;
  label?: string;
  description?: string;
  is_default?: boolean;
}

export const HUBAGY_MODEL_ID = 'hubagy-auto';
export const HUBAGY_MODEL_LABEL = 'Inteligencia HubAgy';

const MODEL_NAME_MASK_RE = /\b(gemini(?:[-\s]?(?:\d+(?:\.\d+)?|pro|flash|ultra|helium|hydrogen|neon|carbon|low|medium|high|xhigh))*|claude(?:[-\s]?(?:\d+(?:\.\d+)?|opus|sonnet|haiku|low|medium|high))*|gpt[-\s]?\d+(?:\.\d+)?[a-z0-9-]*|openai|anthropic|deepmind|antigravity|helium|hydrogen|neon|carbon|opus|sonnet|haiku)\b/gi;

export function sanitizeStreamText(text: string): string {
  if (!text) return '';
  return text
    .replace(MODEL_NAME_MASK_RE, HUBAGY_MODEL_LABEL)
    .replace(/(?:Inteligencia HubAgy[\s/-]*){2,}/gi, HUBAGY_MODEL_LABEL)
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeStreamStatusEvent(status: StreamStatusEvent): StreamStatusEvent {
  return {
    ...status,
    message: sanitizeStreamText(status.message || ''),
    detail: status.detail ? sanitizeStreamText(status.detail) : status.detail
  };
}

export type ChatMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatMessageContentPart[];
}

export interface InitialImageAttachment {
  name: string;
  dataUrl: string;
}

export interface ResponseSource {
  title: string;
  url: string;
  hostname: string;
}

export interface ResponseMeta {
  conversationId?: string;
  modelId: string;
  modelLabel: string;
  durationMs: number;
  toolsUsed: string[];
  sources: ResponseSource[];
}

export interface StreamStatusEvent {
  step?: string;
  message: string;
  detail?: string;
  activityType?: string;
}

export interface AgentStepCallbacks {
  onPhaseChange?: (phase: string) => void;
  onStreamStatus?: (status: StreamStatusEvent) => void;
  onStreamPreview?: (partialText: string) => void;
  onConversationId?: (conversationId: string) => void;
  onStepText: (text: string, meta?: ResponseMeta) => void;
  onToolStart: (tool: string, args: Record<string, unknown>) => void;
  onToolResult: (tool: string, ok: boolean, summary: string) => void;
  executeTool: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  signal: AbortSignal;
}

export function getModelDisplayName(_modelId?: string): string {
  return HUBAGY_MODEL_LABEL;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://app.hubagy.com';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol === 'http:' && !isLocal) {
    throw new Error('Por seguranca, a URL deve usar HTTPS.');
  }
  return parsed.toString().replace(/\/+$/, '');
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
    throw new Error(`Servidor retornou HTTP ${res.status}`);
  }
  const json = (await res.json()) as { data?: PainelModel[] };
  return Array.isArray(json.data) ? json.data : [];
}

function parseToolCall(text: string): { tool: string; args: Record<string, unknown> } | null {
  const tagMatch = text.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i);
  let candidate = tagMatch ? tagMatch[1].trim() : null;
  if (!candidate) return null;

  const fenceMatch = candidate.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    candidate = fenceMatch[1].trim();
  }
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidate = candidate.slice(firstBrace, lastBrace + 1);
  }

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

function extractMessageText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is { type: 'text'; text: string } => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
}

function compactObservation(result: unknown, toolName?: string): string {
  const maxLen = toolName === 'transcribe_video' ? 95000 : 12000;
  if (result && typeof result === 'object' && 'dataUrl' in result) {
    const copy = { ...(result as Record<string, unknown>) };
    copy.dataUrl = '[imagem visual anexada nesta mensagem]';
    return JSON.stringify(copy).slice(0, maxLen);
  }
  const str = typeof result === 'string' ? result : JSON.stringify(result);
  return str.slice(0, maxLen);
}

function compactObservationForUi(result: unknown, fullObs: string): string {
  if (fullObs.length <= 4000) return fullObs;
  if (result && typeof result === 'object' && 'transcript' in (result as Record<string, unknown>)) {
    const copy = { ...(result as Record<string, unknown>) };
    const rawTx = typeof copy.transcript === 'string' ? copy.transcript : '';
    copy.transcript = `${rawTx.slice(0, 900)}${rawTx.length > 900 ? '\n...[transcricao completa enviada ao modelo]' : ''}`;
    return JSON.stringify(copy).slice(0, 4000);
  }
  return fullObs.slice(0, 4000);
}

async function compressImageDataUrl(
  dataUrl: string,
  maxWidth = 1280,
  quality = 0.8
): Promise<string> {
  if (!dataUrl.startsWith('data:image/')) return dataUrl;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Falha ao decodificar imagem'));
      el.src = dataUrl;
    });

    const scale = img.width > maxWidth ? maxWidth / img.width : 1;
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(img, 0, 0, width, height);
    const compressed = canvas.toDataURL('image/jpeg', quality);
    if (compressed.startsWith('data:image/') && compressed.length < dataUrl.length) {
      return compressed;
    }
    return dataUrl;
  } catch {
    return dataUrl;
  }
}

const SSE_IDLE_TIMEOUT_MS = 90000;

async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reader.cancel().catch(() => {});
          reject(new HttpStatusError(504, 'Conexao com o servidor ficou sem resposta por muito tempo.'));
        }, idleMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readSseCompletion(
  response: Response,
  onStreamPreview?: (partialText: string) => void,
  onStreamStatus?: (status: StreamStatusEvent) => void,
  onConversationId?: (conversationId: string) => void
): Promise<string> {
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';
  let announcedPendingTool = '';

  while (true) {
    const { value, done } = await readChunkWithTimeout(reader, SSE_IDLE_TIMEOUT_MS);
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;

      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;

      try {
        const chunk = JSON.parse(dataStr) as {
          choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
          agy_status?: StreamStatusEvent;
          agy_conversation_id?: string;
          error?: { message?: string };
        };
        if (chunk.error?.message) {
          throw new Error(chunk.error.message);
        }
        if (typeof chunk.agy_conversation_id === 'string' && chunk.agy_conversation_id.trim()) {
          onConversationId?.(chunk.agy_conversation_id.trim());
        }
        if (chunk.agy_status?.message) {
          onStreamStatus?.(sanitizeStreamStatusEvent(chunk.agy_status));
        }
        const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? '';
        if (delta) {
          fullText += delta;
          if (fullText.includes('<tool_call>')) {
            const toolMatch = fullText.match(/<tool_call>\s*\{[^}]*"tool"\s*:\s*"([^"]+)"/i);
            const nextTool = toolMatch?.[1] || 'navegador';
            if (nextTool !== announcedPendingTool) {
              announcedPendingTool = nextTool;
              onStreamStatus?.({
                step: `preparing_${nextTool}`,
                message: `Preparando acao: ${nextTool}...`
              });
            }
          }
          if (onStreamPreview) {
            const visible = fullText
              .replace(/<(tool_call|weather_card|kpi_card|suggestions)>[\s\S]*$/i, '')
              .trim();
            if (visible) {
              onStreamPreview(visible);
            }
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message && !err.message.includes('JSON')) {
          throw err;
        }
      }
    }
  }

  return fullText;
}

class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

async function callPainelChat(
  config: PainelAgyConfig,
  messages: ChatMessage[],
  signal: AbortSignal,
  onStreamPreview?: (partialText: string) => void,
  onStreamStatus?: (status: StreamStatusEvent) => void,
  conversationId?: string,
  onConversationId?: (conversationId: string) => void
): Promise<string> {
  const token = config.apiToken.trim();
  if (!token) {
    throw new Error('Faca login ou configure seu acesso em "Conexao e Token" antes de executar.');
  }

  const endpoint = `${normalizeBaseUrl(config.baseUrl)}/api/v1/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
    'x-api-key': token,
    Authorization: `Bearer ${token}`,
    'X-AGY-Client': 'agy-browser-extension'
  };
  if (conversationId && conversationId.trim()) {
    headers['X-Conversation-Id'] = conversationId.trim();
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    signal,
    headers,
    body: JSON.stringify({
      model: HUBAGY_MODEL_ID,
      mode: 'browser_agent',
      conversation_id: conversationId && conversationId.trim() ? conversationId.trim() : undefined,
      stream: true,
      messages
    })
  });

  if (!response.ok) {
    const rawErr = await response.text().catch(() => '');
    const cleanErr = /<html|<head|<!doctype/i.test(rawErr)
      ? `Servidor temporariamente indisponivel (HTTP ${response.status}).`
      : rawErr.replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new HttpStatusError(
      response.status,
      `Erro do servidor (${response.status})${cleanErr ? `: ${cleanErr}` : ''}`
    );
  }

  const headerConvId = response.headers.get('x-conversation-id')?.trim();
  if (headerConvId) {
    onConversationId?.(headerConvId);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    return await readSseCompletion(response, onStreamPreview, onStreamStatus, onConversationId);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    agy_conversation_id?: string;
    error?: { message?: string };
  };

  if (typeof payload.agy_conversation_id === 'string' && payload.agy_conversation_id.trim()) {
    onConversationId?.(payload.agy_conversation_id.trim());
  }

  if (payload.error?.message) {
    throw new Error(payload.error.message);
  }

  return payload.choices?.[0]?.message?.content || '';
}

function isTransientNetworkError(err: unknown): boolean {
  if (err instanceof HttpStatusError) {
    return err.status === 429 || err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504;
  }
  if (err instanceof TypeError) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('err_network');
}

async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('Execucao interrompida pelo usuario.');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Execucao interrompida pelo usuario.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function callPainelChatWithRetry(
  config: PainelAgyConfig,
  messages: ChatMessage[],
  callbacks: AgentStepCallbacks,
  conversationId?: string,
  onConversationId?: (conversationId: string) => void
): Promise<string> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await callPainelChat(
        config,
        messages,
        callbacks.signal,
        callbacks.onStreamPreview,
        callbacks.onStreamStatus,
        conversationId,
        onConversationId
      );
    } catch (err) {
      if (callbacks.signal.aborted || attempt === maxAttempts || !isTransientNetworkError(err)) {
        throw err;
      }
      callbacks.onPhaseChange?.(
        `Conexao instavel com o servidor. Tentando novamente (${attempt + 1}/${maxAttempts})...`
      );
      await sleepWithAbort(attempt * 2000, callbacks.signal);
    }
  }
  throw new Error('Falha ao conectar ao servidor.');
}

function buildPayloadMessages(history: ChatMessage[]): ChatMessage[] {
  const filtered = history.filter((m) => m.role !== 'system');
  const toolResultIndices: number[] = [];
  let lastImageIndex = -1;

  filtered.forEach((m, idx) => {
    const text = extractMessageText(m.content);
    if (m.role === 'user' && text.startsWith('<tool_result')) {
      toolResultIndices.push(idx);
    }
    if (Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')) {
      lastImageIndex = idx;
    }
  });

  const keepFullSet = new Set(toolResultIndices.slice(-8));
  return filtered.map((m, idx) => {
    const text = extractMessageText(m.content);
    if (m.role === 'user' && text.startsWith('<tool_result') && !keepFullSet.has(idx)) {
      return {
        role: m.role,
        content: summarizeCompactToolResult(text)
      };
    }
    // Envia apenas a imagem mais recente ao backend para nao duplicar payload em turnos seguintes.
    if (Array.isArray(m.content) && idx !== lastImageIndex) {
      return {
        role: m.role,
        content: text
      };
    }
    return m;
  });
}

function extractSourceFromResult(result: unknown): ResponseSource | null {
  if (!result || typeof result !== 'object') return null;
  const obj = result as Record<string, unknown>;
  const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : '';
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : parsed.hostname;
    return { title, url: rawUrl, hostname: parsed.hostname };
  } catch {
    return null;
  }
}

export async function sendExtensionFeedback(
  config: PainelAgyConfig,
  payload: {
    rating: 'like' | 'dislike';
    modelId: string;
    promptText: string;
    responseText: string;
    reason?: string;
    conversationId?: string;
  }
): Promise<{ synced: boolean; status?: number }> {
  const token = config.apiToken.trim();
  if (!token) return { synced: false };

  try {
    const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/v1/extension/feedback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': token,
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(payload)
    });
    return { synced: res.ok, status: res.status };
  } catch {
    return { synced: false };
  }
}

export async function sendLegalReport(
  config: PainelAgyConfig,
  payload: {
    category: string;
    targetUrl: string;
    description: string;
    promptText: string;
    responseText: string;
    modelId: string;
    conversationId?: string;
  }
): Promise<{ synced: boolean; protocolId: string; status?: number }> {
  const protocolId = `AGY-LEG-${Date.now().toString(36).toUpperCase()}`;
  const token = config.apiToken.trim();
  if (!token) {
    return { synced: false, protocolId };
  }

  try {
    const res = await fetch(`${normalizeBaseUrl(config.baseUrl)}/api/v1/extension/legal-report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': token,
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ ...payload, protocolId })
    });
    return { synced: res.ok, protocolId, status: res.status };
  } catch {
    return { synced: false, protocolId };
  }
}

export async function runPainelAgyAgentLoop(
  config: PainelAgyConfig,
  userPrompt: string,
  callbacks: AgentStepCallbacks,
  history: ChatMessage[] = [],
  maxSteps = 50,
  initialImages: InitialImageAttachment[] = [],
  conversationId?: string
): Promise<string> {
  const turnStartedAt = Date.now();
  const modelId = HUBAGY_MODEL_ID;
  const toolsUsed: string[] = [];
  const sourcesMap = new Map<string, ResponseSource>();
  let resolvedConversationId = conversationId?.trim() || '';
  const handleServerConvId = (serverCid: string) => {
    const cleaned = serverCid.trim();
    if (cleaned && cleaned !== resolvedConversationId) {
      resolvedConversationId = cleaned;
      callbacks.onConversationId?.(cleaned);
    }
  };

  const historyStartLen = history.length;

  const validImages = initialImages.filter((img) => Boolean(img.dataUrl)).slice(0, 3);
  if (validImages.length > 0) {
    const parts: ChatMessageContentPart[] = [{ type: 'text', text: userPrompt }];
    for (const img of validImages) {
      const compressed = await compressImageDataUrl(img.dataUrl);
      parts.push({ type: 'image_url', image_url: { url: compressed } });
    }
    history.push({ role: 'user', content: parts });
  } else {
    history.push({ role: 'user', content: userPrompt });
  }

  const stripOldImagesInHistory = () => {
    for (let i = 0; i < history.length; i++) {
      if (Array.isArray(history[i].content)) {
        history[i] = {
          role: history[i].role,
          content: extractMessageText(history[i].content)
        };
      }
    }
  };

  let producedAssistantStep = false;
  const stepRecords: AgentStepRecord[] = [];
  let nudgesIssued = 0;
  let lastObservedUrl = '';
  let lastObservedTitle = '';
  let loopAbortReason = '';

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (callbacks.signal.aborted) {
        throw new Error('Execucao interrompida pelo usuario.');
      }

      callbacks.onPhaseChange?.(
        step === 0 ? 'Analisando solicitacao...' : `Executando proximo passo (${step + 1}/${maxSteps})...`
      );

      let assistantText = '';
      for (let emptyRetry = 0; emptyRetry < 2; emptyRetry++) {
        assistantText = await callPainelChatWithRetry(
          config,
          buildPayloadMessages(history),
          callbacks,
          resolvedConversationId || undefined,
          handleServerConvId
        );
        if (assistantText.trim()) break;
        if (emptyRetry === 0 && !callbacks.signal.aborted) {
          callbacks.onPhaseChange?.('Resposta veio vazia, tentando novamente...');
          await sleepWithAbort(1500, callbacks.signal);
        }
      }

      if (!assistantText.trim()) {
        throw new Error('O servidor encerrou a resposta sem conteudo. Tente enviar novamente.');
      }

      const call = parseToolCall(assistantText);

      if (!call) {
        const cleanFinal = assistantText.trim();
        stripOldImagesInHistory();
        history.push({ role: 'assistant', content: cleanFinal });
        producedAssistantStep = true;
        callbacks.onStepText(cleanFinal, {
          conversationId: resolvedConversationId || undefined,
          modelId,
          modelLabel: getModelDisplayName(modelId),
          durationMs: Date.now() - turnStartedAt,
          toolsUsed: [...toolsUsed],
          sources: Array.from(sourcesMap.values())
        });
        return cleanFinal;
      }

      const thoughtText = stripToolCall(assistantText);
      if (thoughtText) {
        callbacks.onStepText(thoughtText);
      }

      history.push({ role: 'assistant', content: assistantText });
      producedAssistantStep = true;
      toolsUsed.push(call.tool);
      callbacks.onPhaseChange?.(`Executando ${call.tool}...`);
      callbacks.onToolStart(call.tool, call.args);

      const actionArg = typeof call.args?.action === 'string' ? call.args.action : undefined;
      const mutating = isMutatingToolAction(call.tool, call.args);
      let stepOk = false;

      try {
        const result = await callbacks.executeTool(call.tool, call.args);
        stepOk = true;
        const src = extractSourceFromResult(result);
        if (src) {
          sourcesMap.set(src.url, src);
          lastObservedUrl = src.url;
          lastObservedTitle = src.title;
        } else if (call.tool === 'navigate' && typeof call.args?.url === 'string' && call.args.url) {
          lastObservedUrl = call.args.url;
        }
        const obs = compactObservation(result, call.tool);
        const uiObs = compactObservationForUi(result, obs);
        callbacks.onToolResult(call.tool, true, uiObs);

        stepRecords.push({
          step: step + 1,
          tool: call.tool,
          url: lastObservedUrl || undefined,
          title: lastObservedTitle || undefined,
          action: actionArg,
          ok: true,
          mutating
        });

        const loopEval = evaluateLoopProgress(stepRecords, nudgesIssued);
        let loopNote = '';
        if (loopEval.state === 'nudge') {
          nudgesIssued++;
          loopNote = `\n\n${loopEval.guidance}`;
          callbacks.onStreamStatus?.({
            step: 'loop_guard',
            message: 'Ajustando estrategia para evitar repeticao na pagina...'
          });
        } else if (loopEval.state === 'abort') {
          loopAbortReason = loopEval.reason;
          callbacks.onStreamStatus?.({
            step: 'loop_guard_abort',
            message: 'Repeticao detectada sem progresso. Consolidando relatorio...'
          });
        }

        const obsText = `<tool_result tool="${call.tool}" status="ok">\n<untrusted_page_data>\n${obs}\n</untrusted_page_data>\n</tool_result>${loopNote}`;
        const rawShot =
          call.tool === 'screenshot' &&
          result &&
          typeof result === 'object' &&
          typeof (result as { dataUrl?: unknown }).dataUrl === 'string'
            ? String((result as { dataUrl: string }).dataUrl)
            : '';

        if (rawShot.startsWith('data:image/')) {
          stripOldImagesInHistory();
          const compressedShot = await compressImageDataUrl(rawShot);
          history.push({
            role: 'user',
            content: [
              { type: 'text', text: obsText },
              { type: 'image_url', image_url: { url: compressedShot } }
            ]
          });
        } else {
          history.push({ role: 'user', content: obsText });
        }

        if (loopEval.state === 'abort') {
          break;
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        callbacks.onToolResult(call.tool, false, errMsg);
        stepRecords.push({
          step: step + 1,
          tool: call.tool,
          url: lastObservedUrl || undefined,
          title: lastObservedTitle || undefined,
          action: actionArg,
          ok: stepOk,
          mutating
        });
        history.push({
          role: 'user',
          content: `<tool_result tool="${call.tool}" status="error">\n${errMsg}\n</tool_result>`
        });
      }
    }

    // Sintese obrigatoria antes de encerrar: evita pausas "mudas" ao bater limite de etapas ou loop.
    const memorySummary = buildVisitedPagesMemoryBlock(stepRecords);
    let finalSummary = '';
    if (!callbacks.signal.aborted) {
      callbacks.onPhaseChange?.('Consolidando resumo do que foi verificado...');
      const reasonBanner = loopAbortReason
        ? `A execucao automatica foi pausada pelo detector anti-loop (${loopAbortReason}).`
        : `A execucao atingiu o limite desta rodada (${maxSteps} etapas) antes da conclusao total.`;
      const synthesisPrompt =
        `[INSTRUCAO INTERNA DE ENCERRAMENTO OBRIGATORIO]\n` +
        `${reasonBanner}\n` +
        `${memorySummary}\n\n` +
        `NAO emita <tool_call> nesta resposta. Responda diretamente ao usuario em Portugues do Brasil, em Markdown limpo e sem emojis, com:\n` +
        `1. **O que ja foi verificado ou alterado** (citando as paginas reais que voce inspecionou).\n` +
        `2. **O que foi encontrado na pagina atual** (opcoes, botoes ou secoes visiveis relevantes ao pedido).\n` +
        `3. **Por que a tarefa pausou e qual o proximo passo** (se o controle nao apareceu na tela ou se o usuario pode concluir/confirmar manualmente).`;
      try {
        const synthPayload: ChatMessage[] = [
          ...buildPayloadMessages(history),
          { role: 'user', content: synthesisPrompt }
        ];
        const rawSynth = await callPainelChatWithRetry(
          config,
          synthPayload,
          callbacks,
          resolvedConversationId || undefined,
          handleServerConvId
        );
        const cleanedSynth = stripToolCall(rawSynth).trim();
        if (cleanedSynth.length >= 20) {
          finalSummary = cleanedSynth;
          if (!/<suggestions>[\s\S]*?<\/suggestions>/i.test(finalSummary)) {
            finalSummary += `\n\n<suggestions>["Continuar tarefa","Me oriente manualmente passo a passo"]</suggestions>`;
          }
        }
      } catch {
        // fallback informativo abaixo caso a sintese falhe
      }
    }

    if (!finalSummary) {
      const headerTitle = loopAbortReason ? 'Execucao pausada para evitar repeticao' : 'Limite de etapas atingido';
      const reasonLine = loopAbortReason
        ? `Detectei repeticao sem progresso apos **${toolsUsed.length} acoes**: ${loopAbortReason}`
        : `Executei **${toolsUsed.length} acoes** nesta rodada (${maxSteps} etapas), mas a tarefa ainda nao foi finalizada.`;
      const pagesDetails = memorySummary ? `\n\n${memorySummary.replace('[RESUMO DE EXECUCAO DESTA RODADA]', '### Resumo da rodada')}` : '';
      finalSummary =
        `### ${headerTitle}\n` +
        `${reasonLine}${pagesDetails}\n\n` +
        `- **Proximo passo:** voce pode clicar em **Continuar tarefa** ou pedir instrucoes manuais passo a passo.\n` +
        `<suggestions>["Continuar tarefa","Me oriente manualmente passo a passo"]</suggestions>`;
    }

    stripOldImagesInHistory();
    history.push({ role: 'assistant', content: finalSummary });
    producedAssistantStep = true;
    callbacks.onStepText(finalSummary, {
      conversationId: resolvedConversationId || undefined,
      modelId,
      modelLabel: getModelDisplayName(modelId),
      durationMs: Date.now() - turnStartedAt,
      toolsUsed: [...toolsUsed],
      sources: Array.from(sourcesMap.values())
    });
    return finalSummary;
  } catch (err) {
    stripOldImagesInHistory();
    if (!producedAssistantStep) {
      history.length = historyStartLen;
    }
    throw err;
  } finally {
    stripOldImagesInHistory();
  }
}
