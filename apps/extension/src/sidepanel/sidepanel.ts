import {
  sanitizePromptCredentials,
  type AuditEntry,
  type AutonomyMode,
  type BridgeTransportMode,
  type CloudNoticePayload,
  type DomainRule,
  type DomainRuleAction,
  type ExtensionSettings,
  type PendingApproval,
  type RuntimeSessionState
} from '@agy-browser/shared';
import {
  HUBAGY_MODEL_ID,
  HUBAGY_MODEL_LABEL,
  fetchPainelModels,
  runPainelAgyAgentLoop,
  sendExtensionFeedback,
  sendLegalReport,
  type ChatMessage,
  type ResponseMeta
} from './painel-agy-client.js';
import {
  buildSuggestionsRow,
  extractSuggestionsFromMarkdown,
  renderMarkdownToElement
} from './markdown.js';

interface ComposerAttachment {
  id: string;
  kind: 'region' | 'image' | 'file';
  name: string;
  dataUrl?: string;
  textContent?: string;
  pageUrl?: string;
  pageTitle?: string;
}

interface ShareableTab {
  id: number;
  title: string;
  url: string;
  favIconUrl: string;
  active: boolean;
}

interface UiChatItem {
  kind: 'user' | 'assistant' | 'system' | 'tool';
  text?: string;
  isError?: boolean;
  tool?: string;
  args?: Record<string, unknown>;
  toolOk?: boolean;
  toolResult?: string;
  promptText?: string;
  meta?: ResponseMeta;
  rating?: 'like' | 'dislike' | null;
  llmHistoryBeforeLen?: number;
  attachments?: Array<{ kind: 'region' | 'image' | 'file'; name: string; dataUrl?: string }>;
}

interface SavedConversation {
  id: string;
  title: string;
  updatedAt: number;
  uiItems: UiChatItem[];
  llmHistory: ChatMessage[];
}

interface SavedSkill {
  id: string;
  name: string;
  prompt: string;
  updatedAt: number;
}

const CONVERSATIONS_KEY = 'agy_conversations_v1';
const SKILLS_KEY = 'agy_skills_v1';
const PERSONALIZED_KEY = 'agy_personalized_v1';
const MAX_SAVED_CONVERSATIONS = 25;

interface AgentGroupStatus {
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

let currentSettings: ExtensionSettings;
let currentSession: RuntimeSessionState;
let activeAbortController: AbortController | null = null;
let shareActiveTab = true;
let activeTabMeta: { id?: number; title: string; url: string } | null = null;
let lastGroupStatus: AgentGroupStatus | null = null;
let groupActionMode: 'adopt' | 'focus' | null = null;
let pendingAttachments: ComposerAttachment[] = [];
const extraSharedTabs = new Map<number, ShareableTab>();
let personalizedEnabled = true;

function generateExtensionConversationId(): string {
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return `conv-ext-${rand}`;
}

function normalizeExtensionConversationId(rawId?: string): string {
  const trimmed = (rawId || '').trim();
  if (!trimmed) return generateExtensionConversationId();
  if (/^conv-ext-[a-zA-Z0-9_-]{4,80}$/i.test(trimmed)) return trimmed;
  const clean = trimmed.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  return clean.length >= 4 ? `conv-ext-${clean}` : generateExtensionConversationId();
}

let activeConversationId: string = generateExtensionConversationId();
let uiItems: UiChatItem[] = [];
let conversationHistory: ChatMessage[] = [];
let savedConversations: SavedConversation[] = [];
let savedSkills: SavedSkill[] = [];
let editingSkillId: string | null = null;
let activeMenuResponseItem: UiChatItem | null = null;
let activeLegalContextItem: UiChatItem | null = null;
const assistantActionWrappers = new WeakMap<UiChatItem, HTMLElement>();

function el<T extends Element = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Elemento #${id} nao encontrado.`);
  return node as unknown as T;
}

async function sendBg<T = unknown>(message: Record<string, unknown>): Promise<T> {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) {
    throw new Error(response?.error || 'Falha na comunicacao com o service worker.');
  }
  return response.data as T;
}

async function loadSavedConversations(): Promise<void> {
  const data = await chrome.storage.local.get(CONVERSATIONS_KEY);
  const raw = data[CONVERSATIONS_KEY];
  if (!Array.isArray(raw)) {
    savedConversations = [];
    return;
  }
  savedConversations = (raw as SavedConversation[]).map((conv) => ({
    ...conv,
    id: normalizeExtensionConversationId(conv.id)
  }));
}

async function persistActiveConversation(): Promise<void> {
  if (uiItems.length === 0) return;
  const firstUser = uiItems.find((item) => item.kind === 'user')?.text || 'Conversa';
  const title = firstUser.replace(/\s+/g, ' ').trim().slice(0, 48);

  const entry: SavedConversation = {
    id: activeConversationId,
    title,
    updatedAt: Date.now(),
    uiItems: uiItems.slice(-80),
    llmHistory: conversationHistory.slice(-40)
  };

  savedConversations = [
    entry,
    ...savedConversations.filter((c) => c.id !== activeConversationId)
  ].slice(0, MAX_SAVED_CONVERSATIONS);

  try {
    await chrome.storage.local.set({ [CONVERSATIONS_KEY]: savedConversations });
  } catch {
    // Caso atinja cota do chrome.storage.local por anexos grandes, compacta imagens antigas e tenta novamente.
    savedConversations = savedConversations.map((conv, convIdx) =>
      convIdx === 0
        ? conv
        : {
            ...conv,
            uiItems: conv.uiItems.map((item) =>
              item.attachments
                ? {
                    ...item,
                    attachments: item.attachments.map(({ kind, name }) => ({ kind, name }))
                  }
                : item
            )
          }
    );
    await chrome.storage.local.set({ [CONVERSATIONS_KEY]: savedConversations.slice(0, 12) }).catch(() => {});
  }
  renderMenuConversations();
}

async function loadSavedSkills(): Promise<void> {
  const data = await chrome.storage.local.get(SKILLS_KEY);
  const raw = data[SKILLS_KEY];
  savedSkills = Array.isArray(raw) ? (raw as SavedSkill[]) : [];
}

async function persistSkills(): Promise<void> {
  await chrome.storage.local.set({ [SKILLS_KEY]: savedSkills });
  renderSkillsList();
  renderPlusSkillsMenu();
}

function renderPlusSkillsMenu(): void {
  const container = el<HTMLDivElement>('plus-skills-section');
  container.innerHTML = '';

  if (savedSkills.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'plus-item muted';
    empty.textContent = 'Nenhuma habilidade salva';
    container.appendChild(empty);
    return;
  }

  for (const skill of savedSkills) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'plus-item';
    btn.textContent = `/${skill.name}`;
    btn.title = skill.prompt;
    btn.addEventListener('click', () => {
      el<HTMLElement>('plus-menu').classList.add('hidden');
      const input = el<HTMLTextAreaElement>('prompt-input');
      if (input.value.trim() === '/') {
        input.value = '';
      }
      void handleSendPrompt(skill.prompt);
    });
    container.appendChild(btn);
  }
}

function renderSkillsList(): void {
  const list = el<HTMLUListElement>('skills-list');
  list.innerHTML = '';

  if (savedSkills.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = 'Passe o mouse em uma mensagem sua para salvar como habilidade.';
    list.appendChild(empty);
    return;
  }

  for (const skill of savedSkills) {
    const li = document.createElement('li');
    li.className = 'skill-item-row';

    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = skill.name;
    const sub = document.createElement('div');
    sub.className = 'muted';
    sub.textContent = skill.prompt.slice(0, 72);
    info.appendChild(title);
    info.appendChild(sub);

    const actions = document.createElement('div');
    actions.className = 'skill-item-actions';

    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'link-btn';
    runBtn.textContent = 'Usar';
    runBtn.addEventListener('click', () => {
      showView('chat');
      void handleSendPrompt(skill.prompt);
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'link-btn';
    editBtn.textContent = 'Editar';
    editBtn.addEventListener('click', () => {
      editingSkillId = skill.id;
      el<HTMLInputElement>('skill-name-input').value = skill.name;
      el<HTMLTextAreaElement>('skill-prompt-input').value = skill.prompt;
      el<HTMLDivElement>('skill-feedback').textContent = '';
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'link-btn';
    delBtn.textContent = 'Excluir';
    delBtn.addEventListener('click', async () => {
      savedSkills = savedSkills.filter((s) => s.id !== skill.id);
      await persistSkills();
    });

    actions.appendChild(runBtn);
    actions.appendChild(editBtn);
    actions.appendChild(delBtn);

    li.appendChild(info);
    li.appendChild(actions);
    list.appendChild(li);
  }
}

function openAddSkillView(prefillPrompt = ''): void {
  editingSkillId = null;
  el<HTMLInputElement>('skill-name-input').value = '';
  el<HTMLTextAreaElement>('skill-prompt-input').value = prefillPrompt;
  el<HTMLDivElement>('skill-feedback').textContent = '';
  renderSkillsList();
  showView('skills');
  el<HTMLInputElement>('skill-name-input').focus();
}

function showView(view: 'chat' | 'painel' | 'policy' | 'bridge' | 'audit' | 'details' | 'legal' | 'skills'): void {
  const firstUserTitle = uiItems.find((i) => i.kind === 'user')?.text?.replace(/\s+/g, ' ').trim().slice(0, 34) || '';
  const titles: Record<typeof view, string> = {
    chat: firstUserTitle,
    painel: 'Conexao',
    policy: 'Politicas por Dominio',
    bridge: 'Ponte MCP Hibrida',
    audit: 'Auditoria da Sessao',
    details: 'Detalhes da Resposta',
    legal: 'Informar Problema Juridico',
    skills: 'Adicionar Habilidade'
  };

  const topbarTitle = el<HTMLSpanElement>('topbar-title');
  topbarTitle.textContent = titles[view];
  topbarTitle.classList.toggle('hidden', view === 'chat' && !firstUserTitle);
  el<HTMLButtonElement>('btn-back-chat').classList.toggle('hidden', view === 'chat');
  el<HTMLElement>('view-chat').classList.toggle('hidden', view !== 'chat');

  (['painel', 'policy', 'bridge', 'audit', 'details', 'legal', 'skills'] as const).forEach((name) => {
    el<HTMLElement>(`view-${name}`).classList.toggle('hidden', view !== name);
  });

  updateTopbarChatControls();
}

function updateTopbarChatControls(): void {
  const inChat = !el<HTMLElement>('view-chat').classList.contains('hidden');
  el<HTMLButtonElement>('btn-new-chat').classList.toggle('hidden', !inChat || uiItems.length === 0);
  if (inChat) {
    const firstUserTitle = uiItems.find((i) => i.kind === 'user')?.text?.replace(/\s+/g, ' ').trim().slice(0, 34) || '';
    const topbarTitle = el<HTMLSpanElement>('topbar-title');
    topbarTitle.textContent = firstUserTitle;
    topbarTitle.classList.toggle('hidden', !firstUserTitle);
  }
}

function extractUserFirstName(raw?: string): string {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  const base = clean.includes('@') ? clean.split('@')[0].replace(/[._-]+/g, ' ').trim() : clean;
  const first = base.split(/\s+/).filter(Boolean)[0] || '';
  if (!first) return '';
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function renderHeroGreeting(): void {
  const titleEl = el<HTMLHeadingElement>('hero-title');
  const rawName = currentSession.userName || currentSettings.painelAgy.userName || '';
  const firstName = extractUserFirstName(rawName);
  titleEl.textContent = firstName
    ? `Olá ${firstName}, como posso te ajudar hoje?`
    : 'Olá, como posso te ajudar hoje?';
}

function syncHeroVsFeed(): void {
  const hasToken = Boolean(currentSettings.painelAgy.apiToken.trim());
  const hasMessages = uiItems.length > 0;

  renderHeroGreeting();
  el<HTMLElement>('auth-onboarding').classList.toggle('hidden', hasToken);
  el<HTMLElement>('hero-empty').classList.toggle('hidden', !hasToken || hasMessages);
  el<HTMLElement>('chat-feed').classList.toggle('hidden', !hasToken || !hasMessages);
  const composerWrap = document.querySelector<HTMLElement>('.composer-wrap');
  if (composerWrap) {
    composerWrap.classList.toggle('hidden', !hasToken);
  }
  el<HTMLParagraphElement>('hero-subtitle').classList.toggle('hidden', hasToken);
  syncChatBottomDock(false);
  updateTopbarChatControls();
}

function syncChatBottomDock(scrollToBottom = false): void {
  const dock = el<HTMLDivElement>('chat-bottom-dock');
  const feed = el<HTMLDivElement>('chat-feed');
  const hasToken = Boolean(currentSettings.painelAgy.apiToken.trim());
  const lastItem = uiItems.length > 0 ? uiItems[uiItems.length - 1] : null;
  const dockedItem = hasToken && lastItem?.kind === 'assistant' ? lastItem : null;

  for (const item of uiItems) {
    if (item.kind !== 'assistant') continue;
    const inlineBar = assistantActionWrappers.get(item);
    if (inlineBar) {
      inlineBar.classList.toggle('hidden', item === dockedItem);
    }
  }

  dock.innerHTML = '';
  if (!dockedItem) {
    dock.classList.add('hidden');
    return;
  }

  const { suggestions } = extractSuggestionsFromMarkdown(dockedItem.text || '');
  if (suggestions.length > 0) {
    dock.appendChild(
      buildSuggestionsRow(suggestions, (suggestion) => {
        void handleSendPrompt(suggestion);
      })
    );
  }
  dock.appendChild(createResponseActionBar(dockedItem, true));
  dock.classList.remove('hidden');

  if (scrollToBottom) {
    feed.scrollTop = feed.scrollHeight;
    requestAnimationFrame(() => {
      feed.scrollTop = feed.scrollHeight;
    });
  }
}

function updateSendButtonState(): void {
  const btn = el<HTMLButtonElement>('btn-send-or-stop');
  const iconSend = el<SVGElement>('icon-send');
  const iconStop = el<SVGElement>('icon-stop');
  const hasText =
    Boolean(el<HTMLTextAreaElement>('prompt-input').value.trim()) ||
    pendingAttachments.length > 0;

  if (activeAbortController) {
    btn.classList.remove('ready');
    btn.classList.add('stopping');
    btn.title = 'Parar execucao';
    iconSend.classList.add('hidden');
    iconStop.classList.remove('hidden');
  } else {
    btn.classList.remove('stopping');
    btn.classList.toggle('ready', hasText);
    btn.title = 'Enviar';
    iconSend.classList.remove('hidden');
    iconStop.classList.add('hidden');
  }
}

function makeSvgIcon(pathMarkup: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = pathMarkup;
  return svg;
}

function closeResponseMenu(): void {
  el<HTMLElement>('response-menu-backdrop').classList.add('hidden');
  el<HTMLElement>('response-menu-popover').classList.add('hidden');
  activeMenuResponseItem = null;
}

function openResponseMenu(anchor: HTMLElement, item: UiChatItem): void {
  activeMenuResponseItem = item;
  const popover = el<HTMLElement>('response-menu-popover');
  const backdrop = el<HTMLElement>('response-menu-backdrop');
  backdrop.classList.remove('hidden');
  popover.classList.remove('hidden');

  const rect = anchor.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const top = Math.min(rect.bottom + 6, window.innerHeight - popRect.height - 12);
  const left = Math.max(12, Math.min(rect.left - 80, window.innerWidth - popRect.width - 12));
  popover.style.top = `${Math.max(12, top)}px`;
  popover.style.left = `${left}px`;
}

function openResponseDetailsView(item: UiChatItem): void {
  const meta = item.meta;
  const resolvedConvId = meta?.conversationId || activeConversationId;
  const idRow = el<HTMLDivElement>('details-conv-id-row');
  const idLabel = el<HTMLSpanElement>('details-conv-id');
  const copyIdBtn = el<HTMLButtonElement>('btn-copy-conv-id');
  if (resolvedConvId) {
    idRow.classList.remove('hidden');
    idLabel.textContent = `ID: ${resolvedConvId}`;
    copyIdBtn.textContent = 'Copiar ID';
    copyIdBtn.onclick = async () => {
      await navigator.clipboard.writeText(resolvedConvId).catch(() => {});
      copyIdBtn.textContent = 'Copiado';
      window.setTimeout(() => {
        copyIdBtn.textContent = 'Copiar ID';
      }, 1500);
    };
  } else {
    idRow.classList.add('hidden');
  }
  el<HTMLDivElement>('details-model').textContent = `Motor: ${HUBAGY_MODEL_LABEL}`;
  el<HTMLDivElement>('details-duration').textContent = meta?.durationMs
    ? `Tempo de resposta: ${(meta.durationMs / 1000).toFixed(1)}s`
    : 'Tempo de resposta: nao registrado';
  el<HTMLDivElement>('details-tools').textContent =
    meta?.toolsUsed && meta.toolsUsed.length
      ? `Ferramentas acionadas: ${meta.toolsUsed.join(', ')}`
      : 'Ferramentas acionadas: nenhuma';

  const list = el<HTMLUListElement>('details-sources-list');
  list.innerHTML = '';
  const sources = meta?.sources || [];
  if (!sources.length) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = 'Nenhuma pagina externa consultada nesta resposta.';
    list.appendChild(empty);
  } else {
    for (const src of sources) {
      const li = document.createElement('li');
      li.className = 'source-item';
      const domain = document.createElement('span');
      domain.className = 'muted';
      domain.textContent = src.hostname;
      const link = document.createElement('a');
      link.href = src.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = src.title || src.url;
      li.appendChild(domain);
      li.appendChild(link);
      list.appendChild(li);
    }
  }
  showView('details');
}

function openLegalReportView(item: UiChatItem): void {
  activeLegalContextItem = item;
  const firstSourceUrl = item.meta?.sources?.[0]?.url || activeTabMeta?.url || '';
  el<HTMLInputElement>('legal-url').value = firstSourceUrl;
  el<HTMLTextAreaElement>('legal-description').value = '';
  el<HTMLTextAreaElement>('legal-snippet').value = (item.text || '').slice(0, 800);
  el<HTMLDivElement>('legal-feedback').textContent = '';
  showView('legal');
}

function rebuildFeedFromItems(): void {
  const feed = el<HTMLDivElement>('chat-feed');
  feed.innerHTML = '';

  for (const item of uiItems) {
    if (item.kind === 'tool' && item.tool) {
      renderToolCardElement(item.tool, item.args || {}, {
        ok: item.toolOk !== false,
        rawResult: item.toolResult || ''
      });
    } else if (item.kind !== 'tool' && item.text) {
      appendChatMessage(item.kind, item.text, Boolean(item.isError), false, item);
    }
  }
  syncHeroVsFeed();
  syncChatBottomDock(true);
}

async function regenerateResponseFromItem(item: UiChatItem): Promise<void> {
  if (activeAbortController || !item.promptText) return;
  const idx = uiItems.indexOf(item);
  if (idx === -1) return;

  // Encontra a mensagem do usuario imediatamente anterior ao turno desta resposta.
  let userStartIdx = idx;
  for (let i = idx - 1; i >= 0; i--) {
    if (uiItems[i].kind === 'user') {
      userStartIdx = i;
      break;
    }
  }

  uiItems = uiItems.slice(0, userStartIdx);
  if (typeof item.llmHistoryBeforeLen === 'number') {
    conversationHistory.length = Math.min(conversationHistory.length, item.llmHistoryBeforeLen);
  }
  rebuildFeedFromItems();
  await handleSendPrompt(item.promptText);
}

function createResponseActionBar(item: UiChatItem, includeDisclaimer = true): HTMLElement {
  const container = document.createElement('div');
  container.className = 'msg-assistant-wrap';

  const bar = document.createElement('div');
  bar.className = 'response-actions';

  const btnLike = document.createElement('button');
  btnLike.type = 'button';
  btnLike.className = `resp-action-btn${item.rating === 'like' ? ' active-like' : ''}`;
  btnLike.title = 'Gostei da resposta';
  btnLike.appendChild(
    makeSvgIcon(
      '<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>'
    )
  );

  const btnDislike = document.createElement('button');
  btnDislike.type = 'button';
  btnDislike.className = `resp-action-btn${item.rating === 'dislike' ? ' active-dislike' : ''}`;
  btnDislike.title = 'Nao gostei da resposta';
  btnDislike.appendChild(
    makeSvgIcon(
      '<path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/>'
    )
  );

  const handleRating = async (rating: 'like' | 'dislike') => {
    item.rating = item.rating === rating ? null : rating;
    btnLike.classList.toggle('active-like', item.rating === 'like');
    btnDislike.classList.toggle('active-dislike', item.rating === 'dislike');
    await persistActiveConversation();
    if (item.rating) {
      void sendExtensionFeedback(currentSettings.painelAgy, {
        rating: item.rating,
        modelId: HUBAGY_MODEL_ID,
        promptText: item.promptText || '',
        responseText: item.text || '',
        conversationId: item.meta?.conversationId || activeConversationId
      });
    }
  };
  btnLike.addEventListener('click', () => void handleRating('like'));
  btnDislike.addEventListener('click', () => void handleRating('dislike'));

  const btnRetry = document.createElement('button');
  btnRetry.type = 'button';
  btnRetry.className = 'resp-action-btn';
  btnRetry.title = 'Refazer resposta';
  btnRetry.appendChild(
    makeSvgIcon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>')
  );
  btnRetry.addEventListener('click', () => void regenerateResponseFromItem(item));

  const btnCopy = document.createElement('button');
  btnCopy.type = 'button';
  btnCopy.className = 'resp-action-btn';
  btnCopy.title = 'Copiar resposta';
  const copySvg = '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>';
  const checkSvg = '<path d="M20 6 9 17l-5-5"/>';
  btnCopy.appendChild(makeSvgIcon(copySvg));
  btnCopy.addEventListener('click', async () => {
    try {
      const cleanCopy = (item.text || '').replace(/<(?:suggestions|weather_card|kpi_card)>[\s\S]*?<\/(?:suggestions|weather_card|kpi_card)>/gi, '').trim();
      await navigator.clipboard.writeText(cleanCopy);
      btnCopy.classList.add('active-copied');
      btnCopy.innerHTML = '';
      btnCopy.appendChild(makeSvgIcon(checkSvg));
      window.setTimeout(() => {
        btnCopy.classList.remove('active-copied');
        btnCopy.innerHTML = '';
        btnCopy.appendChild(makeSvgIcon(copySvg));
      }, 1500);
    } catch {
      // ignore
    }
  });

  const btnMore = document.createElement('button');
  btnMore.type = 'button';
  btnMore.className = 'resp-action-btn';
  btnMore.title = 'Mais opcoes';
  btnMore.appendChild(
    makeSvgIcon('<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>')
  );
  btnMore.addEventListener('click', (e) => {
    e.stopPropagation();
    openResponseMenu(btnMore, item);
  });

  bar.appendChild(btnLike);
  bar.appendChild(btnDislike);
  bar.appendChild(btnRetry);
  bar.appendChild(btnCopy);
  bar.appendChild(btnMore);

  const itemConvId = item.meta?.conversationId || activeConversationId;
  if (itemConvId) {
    const convBtn = document.createElement('button');
    convBtn.type = 'button';
    convBtn.className = 'conv-id-chip';
    const shortId = itemConvId.length > 18 ? `${itemConvId.slice(0, 17)}...` : itemConvId;
    convBtn.textContent = shortId;
    convBtn.title = `ID da conversa: ${itemConvId} (clique para copiar)`;
    convBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(itemConvId).catch(() => {});
      convBtn.classList.add('copied');
      convBtn.textContent = 'ID copiado';
      window.setTimeout(() => {
        convBtn.classList.remove('copied');
        convBtn.textContent = shortId;
      }, 1500);
    });
    bar.appendChild(convBtn);
  }

  const sourcesCount = item.meta?.sources?.length || 0;
  if (sourcesCount > 0) {
    const sourcesBtn = document.createElement('button');
    sourcesBtn.type = 'button';
    sourcesBtn.className = 'sources-chip';
    sourcesBtn.textContent = `Fontes (${sourcesCount})`;
    sourcesBtn.addEventListener('click', () => openResponseDetailsView(item));
    bar.appendChild(sourcesBtn);
  }

  container.appendChild(bar);
  if (includeDisclaimer) {
    const disclaimer = document.createElement('div');
    disclaimer.className = 'ai-disclaimer';
    disclaimer.textContent = 'A IA pode cometer erros. Confira acoes importantes.';
    container.appendChild(disclaimer);
  }
  return container;
}

async function editAndResendFromUserItem(item: UiChatItem, newText: string): Promise<void> {
  if (activeAbortController) return;
  const trimmed = newText.trim();
  if (!trimmed) return;
  const idx = uiItems.indexOf(item);
  if (idx === -1) return;

  uiItems = uiItems.slice(0, idx);
  if (typeof item.llmHistoryBeforeLen === 'number') {
    conversationHistory.length = Math.min(conversationHistory.length, item.llmHistoryBeforeLen);
  } else if (idx === 0) {
    conversationHistory.length = 0;
  }
  rebuildFeedFromItems();
  await handleSendPrompt(trimmed);
}

function createUserMessageNode(item: UiChatItem): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'msg-user-wrap';

  if (item.attachments && item.attachments.length > 0) {
    const attRow = document.createElement('div');
    attRow.className = 'msg-user-attachments';
    for (const att of item.attachments) {
      if (att.dataUrl) {
        const img = document.createElement('img');
        img.className = 'msg-user-thumb';
        img.src = att.dataUrl;
        img.alt = att.name;
        attRow.appendChild(img);
      }
    }
    if (attRow.childElementCount > 0) {
      wrap.appendChild(attRow);
    }
  }

  const bubble = document.createElement('div');
  bubble.className = 'msg msg-user';
  bubble.textContent = item.text || '';

  const actions = document.createElement('div');
  actions.className = 'user-hover-actions';

  const btnSkill = document.createElement('button');
  btnSkill.type = 'button';
  btnSkill.className = 'resp-action-btn';
  btnSkill.title = 'Salvar como habilidade';
  btnSkill.appendChild(
    makeSvgIcon('<path d="M8 2h8a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z"/><path d="M9 7h6M9 11h6M9 15h4"/>')
  );
  btnSkill.addEventListener('click', () => openAddSkillView(item.text || ''));

  const btnCopy = document.createElement('button');
  btnCopy.type = 'button';
  btnCopy.className = 'resp-action-btn';
  btnCopy.title = 'Copiar comando';
  const copySvg = '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>';
  const checkSvg = '<path d="M20 6 9 17l-5-5"/>';
  btnCopy.appendChild(makeSvgIcon(copySvg));
  btnCopy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(item.text || '');
      btnCopy.classList.add('active-copied');
      btnCopy.innerHTML = '';
      btnCopy.appendChild(makeSvgIcon(checkSvg));
      window.setTimeout(() => {
        btnCopy.classList.remove('active-copied');
        btnCopy.innerHTML = '';
        btnCopy.appendChild(makeSvgIcon(copySvg));
      }, 1500);
    } catch {
      // ignore
    }
  });

  const btnEdit = document.createElement('button');
  btnEdit.type = 'button';
  btnEdit.className = 'resp-action-btn';
  btnEdit.title = 'Editar comando';
  btnEdit.appendChild(
    makeSvgIcon('<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z"/>')
  );
  btnEdit.addEventListener('click', () => {
    if (activeAbortController) return;
    bubble.classList.add('hidden');
    actions.classList.add('hidden');

    const editBox = document.createElement('div');
    editBox.className = 'user-edit-box';
    const ta = document.createElement('textarea');
    ta.rows = 3;
    ta.value = item.text || '';

    const row = document.createElement('div');
    row.className = 'user-edit-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-secondary btn-sm';
    cancelBtn.textContent = 'Cancelar';
    cancelBtn.addEventListener('click', () => {
      editBox.remove();
      bubble.classList.remove('hidden');
      actions.classList.remove('hidden');
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-primary btn-sm';
    saveBtn.textContent = 'Atualizar';
    saveBtn.addEventListener('click', () => {
      void editAndResendFromUserItem(item, ta.value);
    });

    row.appendChild(cancelBtn);
    row.appendChild(saveBtn);
    editBox.appendChild(ta);
    editBox.appendChild(row);
    wrap.appendChild(editBox);
    ta.focus();
  });

  actions.appendChild(btnSkill);
  actions.appendChild(btnCopy);
  actions.appendChild(btnEdit);

  wrap.appendChild(bubble);
  wrap.appendChild(actions);
  return wrap;
}

function appendChatMessage(
  kind: 'user' | 'assistant' | 'system',
  text: string,
  isError = false,
  record = true,
  existingItem?: UiChatItem
): UiChatItem {
  const item: UiChatItem = existingItem || { kind, text, isError };
  if (record) {
    uiItems.push(item);
    syncHeroVsFeed();
  }

  const feed = el<HTMLDivElement>('chat-feed');
  if (kind === 'user') {
    feed.appendChild(createUserMessageNode(item));
  } else {
    const div = document.createElement('div');
    div.className = `msg msg-${kind}${isError ? ' err' : ''}`;
    if (kind === 'assistant') {
      div.appendChild(
        renderMarkdownToElement(
          text,
          (suggestion) => {
            void handleSendPrompt(suggestion);
          },
          { omitSuggestions: true }
        )
      );
      const inlineBar = createResponseActionBar(item, false);
      assistantActionWrappers.set(item, inlineBar);
      div.appendChild(inlineBar);
    } else {
      div.textContent = text;
    }
    feed.appendChild(div);
  }
  if (record) {
    syncChatBottomDock(true);
  } else {
    feed.scrollTop = feed.scrollHeight;
  }
  return item;
}

function describeToolAction(tool: string, args: Record<string, unknown>): string {
  switch (tool) {
    case 'tabs_context':
      return 'Verificando abas visiveis';
    case 'tabs_create':
      return `Abrindo nova aba${typeof args.url === 'string' && args.url ? ` (${args.url.slice(0, 38)})` : ''}`;
    case 'tabs_close':
      return 'Fechando aba';
    case 'navigate': {
      if (args.action && args.action !== 'goto') return `Navegando (${String(args.action)})`;
      if (typeof args.url === 'string') {
        try {
          return `Navegando para ${new URL(args.url).hostname}`;
        } catch {
          return 'Navegando na aba';
        }
      }
      return 'Navegando na aba';
    }
    case 'read_page':
      return 'Mapeando elementos da pagina';
    case 'get_page_text':
      return 'Lendo conteudo da pagina';
    case 'transcribe_video':
      return 'Extraindo transcricao completa do video';
    case 'screenshot':
      return 'Capturando tela da aba';
    case 'computer':
      return `Executando acao (${String(args.action || 'interacao')})`;
    case 'form_input':
      return `Preenchendo campo ${String(args.refId || '')}`;
    default:
      return `Executando ${tool}`;
  }
}

function formatToolResultStatus(tool: string, ok: boolean, summary: string): string {
  if (!ok) return `Erro: ${summary.slice(0, 72)}`;
  try {
    const parsed = JSON.parse(summary) as Record<string, unknown>;
    if (tool === 'tabs_context' && Array.isArray(parsed.tabs)) {
      return `${parsed.tabs.length} aba(s)`;
    }
    if (tool === 'read_page' && typeof parsed.elementCount === 'number') {
      return `${parsed.elementCount} elementos`;
    }
    if (tool === 'get_page_text' && typeof parsed.text === 'string') {
      return `${parsed.text.length} chars`;
    }
    if (tool === 'transcribe_video') {
      const chars = typeof parsed.charCount === 'number'
        ? parsed.charCount
        : (typeof parsed.transcript === 'string' ? parsed.transcript.length : 0);
      const segs = typeof parsed.segmentCount === 'number' && parsed.segmentCount > 0
        ? ` (${parsed.segmentCount} blocos)`
        : '';
      return chars > 0 ? `${chars} chars${segs}` : 'Transcrito';
    }
  } catch {
    // Segue com status padrao.
  }
  return 'Concluido';
}

function renderToolCardElement(
  tool: string,
  args: Record<string, unknown>,
  finished?: { ok: boolean; rawResult: string }
) {
  const feed = el<HTMLDivElement>('chat-feed');
  const details = document.createElement('details');
  details.className = finished
    ? `tool-card${finished.ok ? '' : ' err'}`
    : 'tool-card running';

  const summary = document.createElement('summary');
  const title = document.createElement('span');
  title.className = 'tool-title';
  title.textContent = describeToolAction(tool, args);

  const status = document.createElement('span');
  status.className = 'tool-status';
  status.textContent = finished
    ? formatToolResultStatus(tool, finished.ok, finished.rawResult)
    : 'Executando...';

  summary.appendChild(title);
  summary.appendChild(status);

  const detail = document.createElement('pre');
  detail.className = 'tool-detail';
  detail.textContent = `Parametros:\n${JSON.stringify(args, null, 2)}${
    finished ? `\n\nResultado:\n${finished.rawResult.slice(0, 600)}` : ''
  }`;

  details.appendChild(summary);
  details.appendChild(detail);
  feed.appendChild(details);
  feed.scrollTop = feed.scrollHeight;

  return {
    finish(ok: boolean, rawResult: string) {
      details.classList.remove('running');
      if (!ok) details.classList.add('err');
      status.textContent = formatToolResultStatus(tool, ok, rawResult);
      detail.textContent += `\n\nResultado:\n${rawResult.slice(0, 600)}`;
    }
  };
}

function createLiveActivityIndicator(initialText: string) {
  const feed = el<HTMLDivElement>('chat-feed');
  const box = document.createElement('div');
  box.className = 'live-activity';

  const head = document.createElement('div');
  head.className = 'live-activity-head';

  const dots = document.createElement('div');
  dots.className = 'thinking-dots';
  dots.appendChild(document.createElement('span'));
  dots.appendChild(document.createElement('span'));
  dots.appendChild(document.createElement('span'));

  const label = document.createElement('span');
  label.className = 'live-phase-label';
  label.textContent = initialText;

  const timerEl = document.createElement('span');
  timerEl.className = 'live-timer';
  timerEl.textContent = '0s';

  head.appendChild(dots);
  head.appendChild(label);
  head.appendChild(timerEl);
  box.appendChild(head);

  const stepsList = document.createElement('div');
  stepsList.className = 'live-steps-timeline';
  box.appendChild(stepsList);

  const previewEl = document.createElement('div');
  previewEl.className = 'live-preview hidden';
  box.appendChild(previewEl);

  feed.appendChild(box);
  feed.scrollTop = feed.scrollHeight;

  const stepsHistory: string[] = [];
  const renderSteps = () => {
    stepsList.innerHTML = '';
    const recent = stepsHistory.slice(-5);
    recent.forEach((msg, idx) => {
      const row = document.createElement('div');
      const isLast = idx === recent.length - 1;
      row.className = `live-step-row ${isLast ? 'is-active' : 'is-done'}`;

      const marker = document.createElement('span');
      marker.className = 'live-step-marker';
      marker.textContent = isLast ? '' : '\u2713';

      const textSpan = document.createElement('span');
      textSpan.className = 'live-step-text';
      textSpan.textContent = msg;

      row.appendChild(marker);
      row.appendChild(textSpan);
      stepsList.appendChild(row);
    });
  };

  const pushStep = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    label.textContent = clean;
    if (stepsHistory[stepsHistory.length - 1] !== clean) {
      stepsHistory.push(clean);
      renderSteps();
    }
    feed.appendChild(box);
    feed.scrollTop = feed.scrollHeight;
  };

  pushStep(initialText);

  const startedAt = Date.now();
  const interval = window.setInterval(() => {
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    timerEl.textContent = `${secs}s`;
  }, 500);

  return {
    setPhase(text: string) {
      previewEl.classList.add('hidden');
      previewEl.innerHTML = '';
      pushStep(text);
    },
    pushStatus(text: string) {
      pushStep(text);
    },
    setPreview(markdown: string) {
      previewEl.classList.remove('hidden');
      previewEl.innerHTML = '';
      previewEl.appendChild(renderMarkdownToElement(markdown, undefined, { omitSuggestions: true }));
      feed.appendChild(box);
      feed.scrollTop = feed.scrollHeight;
    },
    remove() {
      clearInterval(interval);
      box.remove();
    }
  };
}

async function refreshActiveTabLabel(): Promise<void> {
  let groupStatus: AgentGroupStatus | null = null;
  try {
    groupStatus = await sendBg<AgentGroupStatus>({ type: 'GET_GROUP_STATUS' });
    lastGroupStatus = groupStatus;
    const tab = groupStatus.activeTab;
    if (tab?.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
      activeTabMeta = { id: tab.id, title: tab.title || tab.url, url: tab.url };
    } else {
      activeTabMeta = tab?.title ? { id: tab.id, title: tab.title, url: '' } : null;
    }
  } catch {
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab?.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
        activeTabMeta = { id: tab.id, title: tab.title || tab.url, url: tab.url };
      } else {
        activeTabMeta = tab?.title ? { id: tab.id, title: tab.title, url: '' } : null;
      }
    } catch {
      activeTabMeta = null;
    }
  }

  const bar = el<HTMLDivElement>('share-bar');
  const label = el<HTMLSpanElement>('share-tab-label');
  const dot = el<HTMLSpanElement>('share-group-dot');
  const actionBtn = el<HTMLButtonElement>('btn-group-action');
  const cleanBtn = el<HTMLButtonElement>('btn-group-clean');

  const groupCount = groupStatus?.groupTabs.length || 0;
  const activeInGroup = Boolean(groupStatus?.activeTab?.inAgentGroup);
  const activeShareable = Boolean(groupStatus?.activeTab?.shareable);
  const isRunning = Boolean(currentSession?.agentRunning || activeAbortController);

  bar.classList.toggle('paused', !shareActiveTab && !activeInGroup && groupCount === 0);
  dot.classList.toggle('hidden', groupCount === 0);
  dot.classList.toggle('running', isRunning && groupCount > 0);
  cleanBtn.classList.toggle('hidden', groupCount === 0 || isRunning);

  groupActionMode = null;
  actionBtn.classList.add('hidden');

  if (activeInGroup) {
    const groupPrefix = groupCount > 1 ? `Grupo HubAgy (${groupCount})` : 'Grupo HubAgy';
    label.textContent = activeTabMeta?.title
      ? `${groupPrefix} · "${activeTabMeta.title}"`
      : groupPrefix;
  } else if (groupCount > 0 && isRunning) {
    label.textContent = `HubAgy operando em 2o plano (${groupCount} aba${groupCount > 1 ? 's' : ''})`;
    if (groupStatus?.workingTabId) {
      groupActionMode = 'focus';
      actionBtn.textContent = 'Ver aba IA';
      actionBtn.title = 'Focar a aba em que o HubAgy esta operando no grupo';
      actionBtn.classList.remove('hidden');
    }
  } else if (!shareActiveTab && extraSharedTabs.size === 0) {
    label.textContent =
      groupCount > 0
        ? `Grupo HubAgy em 2o plano (${groupCount} aba${groupCount > 1 ? 's' : ''})`
        : 'Compartilhamento da aba pausado';
    if (groupCount > 0 && groupStatus?.workingTabId) {
      groupActionMode = 'focus';
      actionBtn.textContent = 'Ver aba IA';
      actionBtn.title = 'Ir para a aba ativa no grupo HubAgy';
      actionBtn.classList.remove('hidden');
    }
  } else if (extraSharedTabs.size > 0) {
    const total = extraSharedTabs.size + (shareActiveTab && activeTabMeta?.url ? 1 : 0);
    label.textContent = `Compartilhando ${total} guia(s)`;
    if (activeShareable) {
      groupActionMode = 'adopt';
      actionBtn.textContent = '+ Grupo';
      actionBtn.title = 'Mover a aba atual para dentro do grupo HubAgy sem recarregar';
      actionBtn.classList.remove('hidden');
    }
  } else if (activeTabMeta?.title) {
    label.textContent = activeShareable
      ? `Aba "${activeTabMeta.title}" (isolada no grupo)`
      : `Compartilhando "${activeTabMeta.title}"`;
    if (activeShareable) {
      groupActionMode = 'adopt';
      actionBtn.textContent = '+ Grupo';
      actionBtn.title = 'Mover esta aba para o grupo HubAgy sem recarregar';
      actionBtn.classList.remove('hidden');
    }
  } else {
    label.textContent =
      groupCount > 0
        ? `Grupo HubAgy pronto (${groupCount} aba${groupCount > 1 ? 's' : ''})`
        : 'Pronto para operar no grupo HubAgy';
  }
}

function renderAttachmentsStrip(): void {
  const strip = el<HTMLDivElement>('attachments-strip');
  strip.innerHTML = '';

  if (pendingAttachments.length === 0) {
    strip.classList.add('hidden');
    updateSendButtonState();
    return;
  }

  strip.classList.remove('hidden');
  for (const att of pendingAttachments) {
    if (att.dataUrl) {
      const card = document.createElement('div');
      card.className = 'attach-thumb-card';
      const img = document.createElement('img');
      img.src = att.dataUrl;
      img.alt = att.name;
      card.appendChild(img);

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'attach-remove-btn';
      rm.textContent = '×';
      rm.title = 'Remover anexo';
      rm.addEventListener('click', () => {
        pendingAttachments = pendingAttachments.filter((a) => a.id !== att.id);
        renderAttachmentsStrip();
      });
      card.appendChild(rm);
      strip.appendChild(card);
    } else {
      const pill = document.createElement('div');
      pill.className = 'attach-file-pill';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = att.name;
      pill.appendChild(nameSpan);

      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'attach-remove-btn';
      rm.textContent = '×';
      rm.title = 'Remover arquivo';
      rm.addEventListener('click', () => {
        pendingAttachments = pendingAttachments.filter((a) => a.id !== att.id);
        renderAttachmentsStrip();
      });
      pill.appendChild(rm);
      strip.appendChild(pill);
    }
  }
  updateSendButtonState();
}

async function cropScreenshotToDataUrl(
  fullDataUrl: string,
  rect: { x: number; y: number; width: number; height: number; dpr?: number }
): Promise<string> {
  if (!fullDataUrl) return '';
  return await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const dpr = rect.dpr || 1;
        const sx = Math.max(0, Math.round(rect.x * dpr));
        const sy = Math.max(0, Math.round(rect.y * dpr));
        const sw = Math.max(1, Math.min(img.width - sx, Math.round(rect.width * dpr)));
        const sh = Math.max(1, Math.min(img.height - sy, Math.round(rect.height * dpr)));

        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(fullDataUrl);
          return;
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        resolve(canvas.toDataURL('image/png'));
      } catch {
        resolve(fullDataUrl);
      }
    };
    img.onerror = () => resolve(fullDataUrl);
    img.src = fullDataUrl;
  });
}

function createPlusTabRow(tab: ShareableTab): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'menu-item plus-tab-item';

  const left = document.createElement('div');
  left.className = 'plus-tab-left';

  if (tab.favIconUrl && /^https?:\/\//i.test(tab.favIconUrl)) {
    const img = document.createElement('img');
    img.className = 'tab-favicon';
    img.src = tab.favIconUrl;
    img.alt = '';
    left.appendChild(img);
  } else {
    const globe = document.createElement('span');
    globe.className = 'muted';
    globe.textContent = '@';
    left.appendChild(globe);
  }

  const title = document.createElement('span');
  title.className = 'tab-title-trunc';
  title.textContent = tab.title;
  left.appendChild(title);

  if (tab.active) {
    const tag = document.createElement('span');
    tag.className = 'tab-current-tag';
    tag.textContent = '• Guia atual';
    left.appendChild(tag);
  }

  const isSelected = tab.active ? shareActiveTab : extraSharedTabs.has(tab.id);
  const check = document.createElement('span');
  check.className = 'tab-check';
  check.textContent = isSelected ? '✓' : '';

  btn.appendChild(left);
  btn.appendChild(check);
  btn.addEventListener('click', () => {
    if (tab.active) {
      shareActiveTab = !shareActiveTab;
    } else if (extraSharedTabs.has(tab.id)) {
      extraSharedTabs.delete(tab.id);
    } else {
      extraSharedTabs.set(tab.id, tab);
    }
    void refreshActiveTabLabel();
    void refreshPlusTabsMenu();
  });

  return btn;
}

async function refreshPlusTabsMenu(): Promise<void> {
  try {
    const tabs = await sendBg<ShareableTab[]>({ type: 'LIST_SHAREABLE_TABS' });
    const previewContainer = el<HTMLDivElement>('plus-tabs-preview');
    const allContainer = el<HTMLDivElement>('plus-tabs-all');
    const moreBtn = el<HTMLButtonElement>('plus-more-tabs');

    previewContainer.innerHTML = '';
    allContainer.innerHTML = '';

    if (tabs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'menu-item muted';
      empty.textContent = 'Nenhuma guia web disponivel';
      previewContainer.appendChild(empty);
      moreBtn.classList.add('hidden');
      return;
    }

    const sorted = [...tabs].sort((a, b) => Number(b.active) - Number(a.active));
    for (const t of sorted.slice(0, 3)) {
      previewContainer.appendChild(createPlusTabRow(t));
    }
    for (const t of sorted) {
      allContainer.appendChild(createPlusTabRow(t));
    }
    moreBtn.classList.toggle('hidden', sorted.length <= 3);
  } catch {
    // ignore
  }
}

function closePlusMenu(): void {
  el<HTMLElement>('plus-menu').classList.add('hidden');
  el<HTMLElement>('plus-view-main').classList.remove('hidden');
  el<HTMLElement>('plus-view-all-tabs').classList.add('hidden');
  el<SVGElement>('icon-plus').classList.remove('hidden');
  el<SVGElement>('icon-plus-close').classList.add('hidden');
}

function openPlusMenu(showAllTabs = false): void {
  el<HTMLElement>('skills-menu').classList.add('hidden');
  void refreshPlusTabsMenu();
  el<HTMLElement>('plus-menu').classList.remove('hidden');
  el<HTMLElement>('plus-view-main').classList.toggle('hidden', showAllTabs);
  el<HTMLElement>('plus-view-all-tabs').classList.toggle('hidden', !showAllTabs);
  el<SVGElement>('icon-plus').classList.add('hidden');
  el<SVGElement>('icon-plus-close').classList.remove('hidden');
}

function setStatusButtonVisual(
  btn: HTMLButtonElement,
  className: string,
  tooltip: string,
  svgInner: string
): void {
  btn.className = `status-icon-btn ${className}`;
  btn.dataset.tooltip = tooltip;
  btn.setAttribute('aria-label', tooltip);
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${svgInner}</svg>`;
}

const ICON_CLOUD_AND_MCP = '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />';
const ICON_CLOUD_CONNECTED = '<path d="M5 12.55a11 11 0 0 1 14.08 0" /><path d="M1.42 9a16 16 0 0 1 21.16 0" /><path d="M8.53 16.11a6 6 0 0 1 6.95 0" /><circle cx="12" cy="20" r="1" fill="currentColor" />';
const ICON_MCP_LOCAL = '<path d="M12 22v-5" /><path d="M9 8V2" /><path d="M15 8V2" /><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />';
const ICON_OFFLINE = '<line x1="2" y1="2" x2="22" y2="22" /><path d="M8.5 16.5a5 5 0 0 1 7 0" /><path d="M2 8.82a15 15 0 0 1 4.17-2.65" /><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76" /><path d="M16.85 11.25a10 10 0 0 1 2.22 1.68" /><circle cx="12" cy="20" r="1" fill="currentColor" />';

const MODE_ICON_CONFIG: Record<AutonomyMode, { cls: string; tip: string; svg: string }> = {
  assisted: {
    cls: 'status-pill-assisted',
    tip: 'Modo Assistido: solicita aprovacao antes de agir fora dos sites permitidos',
    svg: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><polyline points="16 11 18 13 22 9" />'
  },
  readonly: {
    cls: 'status-pill-readonly',
    tip: 'Somente Leitura: apenas le a pagina e bloqueia cliques e formularios',
    svg: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" />'
  },
  autonomous: {
    cls: 'status-pill-autonomous',
    tip: 'Modo Autonomo: executa acoes automaticamente respeitando bloqueios de seguranca',
    svg: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />'
  }
};

function renderStatus(): void {
  const bridgePill = el<HTMLButtonElement>('bridge-pill');
  const primaryPill = el<HTMLButtonElement>('primary-pill');
  const hasCloudToken = Boolean((currentSettings.painelAgy?.apiToken || '').trim());
  const localDeviceId = currentSettings.painelAgy?.deviceId || currentSession.deviceId || '';
  const localAlias = currentSettings.painelAgy?.deviceAlias || currentSession.deviceAlias || 'Este navegador';
  const primaryId = currentSession.primaryDeviceId || null;
  const primaryAlias = currentSession.primaryDeviceAlias || null;
  const isThisPrimary = Boolean(localDeviceId && primaryId && localDeviceId === primaryId);
  const deviceLabel = isThisPrimary ? `${localAlias} • Principal` : localAlias;

  if (currentSession.cloudConnected && currentSession.bridgeConnected) {
    setStatusButtonVisual(bridgePill, 'status-pill-ok', `Chrome + MCP Conectados (${deviceLabel})`, ICON_CLOUD_AND_MCP);
    bridgePill.classList.remove('hidden');
  } else if (currentSession.cloudConnected) {
    setStatusButtonVisual(bridgePill, 'status-pill-ok', `Chrome Conectado (${deviceLabel})`, ICON_CLOUD_CONNECTED);
    bridgePill.classList.remove('hidden');
  } else if (currentSession.bridgeConnected) {
    const mcpLabel = currentSession.bridgeTransport === 'native' ? 'MCP Native: ponte local ativa' : 'MCP Ativo: ponte local conectada';
    setStatusButtonVisual(bridgePill, 'status-pill-ok', mcpLabel, ICON_MCP_LOCAL);
    bridgePill.classList.remove('hidden');
  } else if (hasCloudToken) {
    const offTip = currentSession.cloudError ? `Offline: ${currentSession.cloudError}` : 'Offline: reconectando...';
    setStatusButtonVisual(bridgePill, 'status-pill-offline', offTip, ICON_OFFLINE);
    bridgePill.classList.remove('hidden');
  } else {
    bridgePill.classList.add('hidden');
  }

  if (isThisPrimary && hasCloudToken) {
    primaryPill.dataset.tooltip = `Navegador principal ativo (${localAlias})`;
    primaryPill.setAttribute('aria-label', primaryPill.dataset.tooltip);
    primaryPill.classList.remove('hidden');
  } else {
    primaryPill.classList.add('hidden');
  }

  const primaryStatusEl = document.getElementById('primary-browser-status');
  const primaryToggleBtn = document.getElementById('btn-toggle-primary-browser') as HTMLButtonElement | null;
  if (primaryStatusEl && primaryToggleBtn) {
    if (isThisPrimary) {
      primaryStatusEl.textContent = `Ativo: ${localAlias} e o navegador principal`;
      primaryToggleBtn.textContent = 'Remover principal';
    } else if (primaryId) {
      primaryStatusEl.textContent = `Principal atual: ${primaryAlias || 'Outro navegador'}`;
      primaryToggleBtn.textContent = 'Definir este como principal';
    } else {
      primaryStatusEl.textContent = 'Nenhum principal definido (automatico/seletor)';
      primaryToggleBtn.textContent = 'Definir este como principal';
    }
    primaryToggleBtn.disabled = !hasCloudToken;
  }

  const modeCfg = MODE_ICON_CONFIG[currentSettings.policy.mode] || MODE_ICON_CONFIG.assisted;
  setStatusButtonVisual(el<HTMLButtonElement>('mode-pill'), modeCfg.cls, modeCfg.tip, modeCfg.svg);

  const errBox = el<HTMLDivElement>('bridge-error');
  const activeErr = !currentSession.cloudConnected && hasCloudToken && currentSession.cloudError
    ? currentSession.cloudError
    : (!currentSession.bridgeConnected && currentSession.lastBridgeError ? currentSession.lastBridgeError : '');
  if (activeErr) {
    errBox.textContent = activeErr;
    errBox.classList.remove('hidden');
  } else {
    errBox.classList.add('hidden');
  }
}

function renderApprovalBanner(approval: PendingApproval | null): void {
  const banner = el<HTMLElement>('approval-banner');
  if (!approval) {
    banner.classList.add('hidden');
    return;
  }

  el<HTMLDivElement>('approval-summary').textContent =
    `[${approval.source.toUpperCase()}] ${approval.tool} em ${approval.hostname} — ${approval.reason}`;
  el<HTMLPreElement>('approval-args').textContent = JSON.stringify(approval.args, null, 2);
  banner.classList.remove('hidden');
}

function renderCloudNoticeBanner(notice: CloudNoticePayload | null | undefined): void {
  const banner = el<HTMLElement>('cloud-notice-banner');
  if (!notice) {
    banner.classList.add('hidden');
    return;
  }

  el<HTMLDivElement>('cloud-notice-title').textContent = notice.title || 'Acao Necessaria no Navegador';
  el<HTMLDivElement>('cloud-notice-desc').textContent = notice.description || '';
  const focusBtn = el<HTMLButtonElement>('btn-cloud-focus-tab');
  focusBtn.classList.toggle('hidden', !(notice.tabId || notice.url));
  banner.classList.remove('hidden');
}

function renderRules(): void {
  const list = el<HTMLUListElement>('rules-list');
  list.innerHTML = '';

  if (!currentSettings.policy.rules.length) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = 'Nenhuma regra cadastrada.';
    list.appendChild(empty);
    return;
  }

  currentSettings.policy.rules.forEach((rule: DomainRule, idx: number) => {
    const li = document.createElement('li');
    const info = document.createElement('span');
    info.textContent = `${rule.pattern} (${rule.action})`;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'link-btn';
    removeBtn.textContent = 'Remover';
    removeBtn.addEventListener('click', async () => {
      const nextRules = currentSettings.policy.rules.filter((_, i) => i !== idx);
      currentSettings = await sendBg<ExtensionSettings>({
        type: 'SAVE_SETTINGS',
        payload: { policy: { ...currentSettings.policy, rules: nextRules } }
      });
      renderRules();
    });

    li.appendChild(info);
    li.appendChild(removeBtn);
    list.appendChild(li);
  });
}

function renderAudit(entries: AuditEntry[]): void {
  const list = el<HTMLUListElement>('audit-list');
  list.innerHTML = '';

  if (!entries.length) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = 'Nenhuma acao registrada nesta sessao.';
    list.appendChild(empty);
    return;
  }

  for (const item of entries.slice(0, 30)) {
    const li = document.createElement('li');
    const time = new Date(item.timestamp).toLocaleTimeString('pt-BR');
    const head = document.createElement('strong');
    head.textContent = `${time} | [${item.source}] ${item.tool} (${item.status})`;
    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent = `${item.hostname}${item.detail ? ` — ${item.detail}` : ''}`;
    li.appendChild(head);
    li.appendChild(sub);
    list.appendChild(li);
  }
}

function populateForms(): void {
  el<HTMLSelectElement>('policy-mode').value = currentSettings.policy.mode;
  el<HTMLSelectElement>('bridge-transport').value = currentSettings.bridge.transport;
  el<HTMLInputElement>('bridge-ws-url').value = currentSettings.bridge.wsUrl;
  el<HTMLInputElement>('bridge-token').value = currentSettings.bridge.pairingToken;
  el<HTMLInputElement>('painel-device-alias').value = currentSettings.painelAgy.deviceAlias || '';
  el<HTMLInputElement>('painel-url').value = currentSettings.painelAgy.baseUrl || 'https://app.hubagy.com/';
  el<HTMLInputElement>('painel-token').value = currentSettings.painelAgy.apiToken;
}

function closeMenu(): void {
  el<HTMLElement>('menu-backdrop').classList.add('hidden');
  el<HTMLElement>('menu-popover').classList.add('hidden');
  el<HTMLElement>('menu-view-main').classList.remove('hidden');
  el<HTMLElement>('menu-view-more').classList.add('hidden');
  el<HTMLElement>('menu-view-settings').classList.add('hidden');
}

function openMenu(): void {
  renderMenuConversations();
  el<HTMLElement>('menu-backdrop').classList.remove('hidden');
  el<HTMLElement>('menu-popover').classList.remove('hidden');
  el<HTMLElement>('menu-view-main').classList.remove('hidden');
  el<HTMLElement>('menu-view-more').classList.add('hidden');
  el<HTMLElement>('menu-view-settings').classList.add('hidden');
}

function loadConversation(conv: SavedConversation): void {
  if (activeAbortController) return;
  activeConversationId = normalizeExtensionConversationId(conv.id);
  uiItems = conv.uiItems.map((x) => ({ ...x }));
  conversationHistory = conv.llmHistory.map((m) => ({ ...m }));
  rebuildFeedFromItems();
  showView('chat');
  closeMenu();
}

function startNewConversation(): void {
  if (activeAbortController) return;
  activeConversationId = generateExtensionConversationId();
  uiItems = [];
  conversationHistory = [];
  el<HTMLDivElement>('chat-feed').innerHTML = '';
  void sendBg({ type: 'RESET_CONVERSATION_TAB_BINDING' }).catch(() => {});
  syncHeroVsFeed();
  showView('chat');
}

function createMenuConversationButton(conv: SavedConversation): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'menu-item menu-recent-item';

  const icon = document.createElement('span');
  icon.textContent = '=';
  icon.className = 'muted';

  const label = document.createElement('span');
  label.className = 'menu-recent-label';
  label.textContent = conv.title;
  btn.title = `${conv.title} (${conv.id})`;

  btn.appendChild(icon);
  btn.appendChild(label);
  btn.addEventListener('click', () => loadConversation(conv));
  return btn;
}

function renderMenuConversations(): void {
  const recentContainer = el<HTMLDivElement>('menu-recent-list');
  const allContainer = el<HTMLDivElement>('menu-all-chats');
  const moreBtn = el<HTMLButtonElement>('menu-more-chats');

  recentContainer.innerHTML = '';
  allContainer.innerHTML = '';

  if (savedConversations.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'menu-item muted';
    empty.textContent = 'Nenhuma conversa recente';
    recentContainer.appendChild(empty);
    moreBtn.classList.add('hidden');
    return;
  }

  for (const conv of savedConversations.slice(0, 5)) {
    recentContainer.appendChild(createMenuConversationButton(conv));
  }

  for (const conv of savedConversations) {
    allContainer.appendChild(createMenuConversationButton(conv));
  }

  moreBtn.classList.toggle('hidden', savedConversations.length <= 5);
}

async function handleSendPrompt(overrideText?: string): Promise<void> {
  const input = el<HTMLTextAreaElement>('prompt-input');
  const typedText = (overrideText ?? input.value).trim();
  if ((!typedText && pendingAttachments.length === 0) || activeAbortController) return;

  const rawPrompt = typedText || 'Analise o conteudo selecionado/anexado.';
  if (!overrideText) {
    input.value = '';
    input.style.height = 'auto';
  }

  const credCheck = sanitizePromptCredentials(rawPrompt);
  if (credCheck.hasCredentials) {
    appendChatMessage(
      'system',
      'Por seguranca, senhas e credenciais informadas foram deletadas imediatamente e nenhuma acao usando credenciais sera executada. A extensao nunca digita senhas nem realiza login; autentique-se manualmente no navegador antes de continuar.',
      true
    );
    updateSendButtonState();
    return;
  }

  const attachmentsForTurn = [...pendingAttachments];
  pendingAttachments = [];
  renderAttachmentsStrip();
  updateSendButtonState();

  const historyLenBeforeTurn = conversationHistory.length;
  appendChatMessage('user', rawPrompt, false, true, {
    kind: 'user',
    text: rawPrompt,
    llmHistoryBeforeLen: historyLenBeforeTurn,
    attachments: attachmentsForTurn.map((a) => ({
      kind: a.kind,
      name: a.name,
      dataUrl: a.dataUrl
    }))
  });

  activeAbortController = new AbortController();
  updateSendButtonState();
  await sendBg({ type: 'SET_AGENT_RUNNING', running: true }).catch(() => {});

  const activity = createLiveActivityIndicator('Preparando ambiente no grupo HubAgy...');

  let turnPrep: {
    mode: 'in_group' | 'cloned' | 'adopted' | 'external_task';
    reason?: string;
    clonedFromTabId?: number;
    workingTab: { id: number; title: string; url: string } | null;
    groupStatus: AgentGroupStatus;
  } | null = null;

  try {
    turnPrep = await sendBg({
      type: 'PREPARE_TURN_TAB',
      sourceTabId: activeTabMeta?.id,
      promptText: rawPrompt,
      shareActiveTab
    });
    if (turnPrep?.mode === 'cloned') {
      activity.pushStatus('Pagina aberta em segundo plano no grupo HubAgy.');
    } else if (turnPrep?.mode === 'adopted') {
      activity.pushStatus('Aba vinculada ao grupo HubAgy preservando estado local.');
    }
    void refreshActiveTabLabel();
  } catch {
    turnPrep = null;
  }

  const contextLines: string[] = [];
  if (turnPrep?.workingTab) {
    const gid = turnPrep.groupStatus.agentGroupId;
    contextLines.push(
      `[Grupo HubAgy ativo: agentGroupId=${gid ?? 'auto'}, workingTabId=${turnPrep.workingTab.id} (execucao isolada em segundo plano, active=false)]`
    );
    contextLines.push(
      `[Aba de trabalho no grupo HubAgy: tabId=${turnPrep.workingTab.id}, titulo="${turnPrep.workingTab.title}", url="${turnPrep.workingTab.url}"]`
    );
    if (turnPrep.mode === 'cloned') {
      contextLines.push(
        `[Isolamento ativo: a pagina original do usuario foi clonada silenciosamente para tabId=${turnPrep.workingTab.id} no grupo HubAgy. Trabalhe estritamente no tabId=${turnPrep.workingTab.id} para nao interferir na navegacao do usuario.]`
      );
    } else if (turnPrep.mode === 'adopted') {
      contextLines.push(
        `[Isolamento ativo: a aba foi movida para o grupo HubAgy sem recarregar para preservar seu estado local. Trabalhe estritamente no tabId=${turnPrep.workingTab.id}.]`
      );
    }
    const otherGroupTabs = turnPrep.groupStatus.groupTabs.filter((t) => t.id !== turnPrep?.workingTab?.id);
    for (const gt of otherGroupTabs.slice(0, 4)) {
      contextLines.push(`[Outra aba no grupo HubAgy: tabId=${gt.id}, titulo="${gt.title}", url="${gt.url}"]`);
    }
  } else if (turnPrep?.mode === 'external_task') {
    contextLines.push(
      '[Escopo de abas: tarefa independente da aba atual do usuario. Use tabs_create com active=false para abrir o destino silenciosamente no grupo HubAgy sem alterar a aba ativa do usuario.]'
    );
  } else if (shareActiveTab && activeTabMeta?.url) {
    const idPart = activeTabMeta.id !== undefined ? `tabId=${activeTabMeta.id}, ` : '';
    contextLines.push(`[Contexto da aba ativa atual: ${idPart}titulo="${activeTabMeta.title}", url="${activeTabMeta.url}"]`);
  }

  for (const extraTab of extraSharedTabs.values()) {
    contextLines.push(`[Guia adicional compartilhada: tabId=${extraTab.id}, titulo="${extraTab.title}", url="${extraTab.url}"]`);
  }
  for (const att of attachmentsForTurn) {
    if (att.kind === 'region') {
      contextLines.push(
        `<selected_screen_region url="${att.pageUrl || ''}" title="${att.pageTitle || ''}">\n${att.textContent || '[regiao visual selecionada sem texto extraido]'}\n</selected_screen_region>`
      );
    } else if (att.textContent) {
      contextLines.push(`<attached_file name="${att.name}">\n${att.textContent}\n</attached_file>`);
    } else {
      contextLines.push(`[Imagem anexada pelo usuario: ${att.name}]`);
    }
  }
  if (personalizedEnabled && savedSkills.length > 0) {
    const names = savedSkills.slice(0, 6).map((s) => s.name).join(', ');
    contextLines.push(`[Inteligencia Personalizada ativa; habilidades salvas: ${names}]`);
  }

  const promptForModel =
    contextLines.length > 0 ? `${contextLines.join('\n')}\n\n${rawPrompt}` : rawPrompt;

  let activeToolIndex = -1;
  let activeToolCard: ReturnType<typeof renderToolCardElement> | null = null;

  const initialImages = attachmentsForTurn
    .filter((a): a is ComposerAttachment & { dataUrl: string } => Boolean(a.dataUrl))
    .slice(0, 3)
    .map((a) => ({ name: a.name, dataUrl: a.dataUrl }));

  let emittedFinalStep = false;
  try {
    const finalReply = await runPainelAgyAgentLoop(
      currentSettings.painelAgy,
      promptForModel,
      {
        signal: activeAbortController.signal,
        onPhaseChange: (phase) => activity.setPhase(phase),
        onStreamStatus: (status) => activity.pushStatus(status.message),
        onStreamPreview: (partial) => activity.setPreview(partial),
        onConversationId: (serverCid) => {
          activeConversationId = normalizeExtensionConversationId(serverCid);
        },
        onStepText: (text, meta) => {
          if (meta) {
            emittedFinalStep = true;
            if (!meta.conversationId) {
              meta.conversationId = activeConversationId;
            } else {
              activeConversationId = normalizeExtensionConversationId(meta.conversationId);
            }
          }
          appendChatMessage('assistant', text, false, true, {
            kind: 'assistant',
            text,
            promptText: rawPrompt,
            meta,
            rating: null,
            llmHistoryBeforeLen: historyLenBeforeTurn
          });
        },
        onToolStart: (tool, args) => {
          uiItems.push({ kind: 'tool', tool, args });
          syncChatBottomDock(false);
          activeToolIndex = uiItems.length - 1;
          activeToolCard = renderToolCardElement(tool, args);
        },
        onToolResult: (_tool, ok, summary) => {
          activeToolCard?.finish(ok, summary);
          if (activeToolIndex >= 0 && uiItems[activeToolIndex]) {
            uiItems[activeToolIndex].toolOk = ok;
            uiItems[activeToolIndex].toolResult = summary;
          }
          activeToolCard = null;
          activeToolIndex = -1;
          void refreshActiveTabLabel();
        },
        executeTool: async (tool, args) => {
          return await sendBg({ type: 'RUN_TOOL', tool, args });
        }
      },
      conversationHistory,
      50,
      initialImages,
      activeConversationId
    );
    if (!emittedFinalStep && finalReply && finalReply.trim()) {
      appendChatMessage('assistant', finalReply.trim(), false, true, {
        kind: 'assistant',
        text: finalReply.trim(),
        promptText: rawPrompt,
        meta: {
          conversationId: activeConversationId,
          modelId: HUBAGY_MODEL_ID,
          modelLabel: HUBAGY_MODEL_LABEL,
          durationMs: 0,
          toolsUsed: [],
          sources: []
        },
        rating: null,
        llmHistoryBeforeLen: historyLenBeforeTurn
      });
    }
    await persistActiveConversation();
  } catch (err) {
    appendChatMessage('system', err instanceof Error ? err.message : String(err), true);
    await persistActiveConversation();
  } finally {
    activity.remove();
    activeAbortController = null;
    updateSendButtonState();
    await sendBg({ type: 'SET_AGENT_RUNNING', running: false }).catch(() => {});
    void refreshActiveTabLabel();
  }
}

async function handleEmergencyStop(): Promise<void> {
  activeAbortController?.abort();
  currentSession = await sendBg<RuntimeSessionState>({ type: 'EMERGENCY_STOP' });
  renderApprovalBanner(null);
  renderStatus();
  updateSendButtonState();
  appendChatMessage('system', 'Execucao interrompida pelo usuario.');
}

function bindEvents(): void {
  el<HTMLButtonElement>('btn-back-chat').addEventListener('click', () => showView('chat'));
  el<HTMLButtonElement>('btn-new-chat').addEventListener('click', () => startNewConversation());

  // Tooltip interativo (hover e clique) para os icones de status no topo
  const statusTooltip = el<HTMLDivElement>('status-tooltip');
  let pinnedTooltipTarget: HTMLElement | null = null;
  const showStatusTooltip = (target: HTMLElement) => {
    const text = target.dataset.tooltip || target.getAttribute('aria-label') || '';
    if (!text) return;
    statusTooltip.textContent = text;
    statusTooltip.classList.remove('hidden');
    const rect = target.getBoundingClientRect();
    const tipWidth = statusTooltip.offsetWidth || 220;
    const left = Math.max(8, Math.min(window.innerWidth - tipWidth - 8, rect.left));
    statusTooltip.style.left = `${left}px`;
    statusTooltip.style.top = `${rect.bottom + 8}px`;
  };
  const hideStatusTooltip = () => {
    statusTooltip.classList.add('hidden');
    pinnedTooltipTarget = null;
  };
  for (const id of ['mode-pill', 'bridge-pill', 'primary-pill', 'security-pill']) {
    const btn = el<HTMLButtonElement>(id);
    btn.addEventListener('mouseenter', () => {
      if (!pinnedTooltipTarget) showStatusTooltip(btn);
    });
    btn.addEventListener('mouseleave', () => {
      if (!pinnedTooltipTarget) hideStatusTooltip();
    });
    btn.addEventListener('focus', () => {
      if (!pinnedTooltipTarget) showStatusTooltip(btn);
    });
    btn.addEventListener('blur', () => {
      if (!pinnedTooltipTarget) hideStatusTooltip();
    });
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (pinnedTooltipTarget === btn) {
        hideStatusTooltip();
      } else {
        pinnedTooltipTarget = btn;
        showStatusTooltip(btn);
      }
    });
  }
  document.addEventListener('click', () => {
    if (pinnedTooltipTarget) hideStatusTooltip();
  });

  el<HTMLButtonElement>('btn-menu').addEventListener('click', () => {
    const isHidden = el<HTMLElement>('menu-popover').classList.contains('hidden');
    if (isHidden) openMenu();
    else closeMenu();
  });
  el<HTMLElement>('menu-backdrop').addEventListener('click', closeMenu);

  el<HTMLButtonElement>('menu-popout').addEventListener('click', async () => {
    closeMenu();
    await chrome.windows.create({
      url: chrome.runtime.getURL('sidepanel/sidepanel.html'),
      type: 'popup',
      width: 430,
      height: 740
    });
  });

  el<HTMLButtonElement>('menu-more-chats').addEventListener('click', () => {
    el<HTMLElement>('menu-view-main').classList.add('hidden');
    el<HTMLElement>('menu-view-more').classList.remove('hidden');
  });

  el<HTMLButtonElement>('menu-back-from-more').addEventListener('click', () => {
    el<HTMLElement>('menu-view-more').classList.add('hidden');
    el<HTMLElement>('menu-view-main').classList.remove('hidden');
  });

  el<HTMLButtonElement>('menu-open-settings').addEventListener('click', () => {
    el<HTMLElement>('menu-view-main').classList.add('hidden');
    el<HTMLElement>('menu-view-settings').classList.remove('hidden');
  });

  el<HTMLButtonElement>('menu-back-from-settings').addEventListener('click', () => {
    el<HTMLElement>('menu-view-settings').classList.add('hidden');
    el<HTMLElement>('menu-view-main').classList.remove('hidden');
  });

  // Popover de acoes por resposta (...)
  el<HTMLElement>('response-menu-backdrop').addEventListener('click', closeResponseMenu);
  el<HTMLButtonElement>('resp-menu-docs').addEventListener('click', async () => {
    const item = activeMenuResponseItem;
    closeResponseMenu();
    if (!item?.text) return;
    await navigator.clipboard.writeText(item.text).catch(() => {});
    await chrome.tabs.create({ url: 'https://docs.google.com/document/create', active: true });
    appendChatMessage('system', 'Texto copiado para a area de transferencia. Cole no novo documento aberto.', false, false);
  });

  el<HTMLButtonElement>('resp-menu-gmail').addEventListener('click', async () => {
    const item = activeMenuResponseItem;
    closeResponseMenu();
    if (!item?.text) return;
    await navigator.clipboard.writeText(item.text).catch(() => {});
    const subject = encodeURIComponent((item.promptText || 'Rascunho').slice(0, 80));
    const body = encodeURIComponent(item.text.slice(0, 1800));
    await chrome.tabs.create({
      url: `https://mail.google.com/mail/?view=cm&fs=1&su=${subject}&body=${body}`,
      active: true
    });
  });

  el<HTMLButtonElement>('resp-menu-legal').addEventListener('click', () => {
    const item = activeMenuResponseItem;
    closeResponseMenu();
    if (item) openLegalReportView(item);
  });

  el<HTMLButtonElement>('resp-menu-copy-id').addEventListener('click', async () => {
    const item = activeMenuResponseItem;
    closeResponseMenu();
    const convId = item?.meta?.conversationId || activeConversationId;
    if (!convId) return;
    await navigator.clipboard.writeText(convId).catch(() => {});
    appendChatMessage('system', `ID da conversa copiado: ${convId}`, false, false);
  });

  el<HTMLButtonElement>('resp-menu-details').addEventListener('click', () => {
    const item = activeMenuResponseItem;
    closeResponseMenu();
    if (item) openResponseDetailsView(item);
  });

  el<HTMLButtonElement>('btn-submit-legal').addEventListener('click', async () => {
    const feedback = el<HTMLDivElement>('legal-feedback');
    const description = el<HTMLTextAreaElement>('legal-description').value.trim();
    if (!description) {
      feedback.textContent = 'Descreva o problema juridico antes de enviar.';
      return;
    }

    feedback.textContent = 'Enviando relato...';
    const category = el<HTMLSelectElement>('legal-category').value;
    const targetUrl = el<HTMLInputElement>('legal-url').value.trim();
    const snippet = el<HTMLTextAreaElement>('legal-snippet').value;

    const result = await sendLegalReport(currentSettings.painelAgy, {
      category,
      targetUrl,
      description,
      promptText: activeLegalContextItem?.promptText || '',
      responseText: snippet,
      modelId: HUBAGY_MODEL_ID,
      conversationId: activeLegalContextItem?.meta?.conversationId || activeConversationId
    });

    // Salva copia local de protocolo no navegador.
    const stored = await chrome.storage.local.get('agy_legal_reports_v1');
    const existing = Array.isArray(stored.agy_legal_reports_v1) ? stored.agy_legal_reports_v1 : [];
    await chrome.storage.local.set({
      agy_legal_reports_v1: [
        {
          protocolId: result.protocolId,
          category,
          targetUrl,
          description,
          createdAt: Date.now(),
          synced: result.synced
        },
        ...existing
      ].slice(0, 50)
    });

    feedback.textContent = result.synced
      ? `Relato enviado. Protocolo: ${result.protocolId}`
      : `Relato registrado localmente (Protocolo: ${result.protocolId}). Conecte sua conta para sincronizar.`;
  });

  document.querySelectorAll<HTMLButtonElement>('[data-open-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.openView as 'painel' | 'policy' | 'bridge' | 'audit' | 'skills';
      closeMenu();
      if (view === 'skills') renderSkillsList();
      showView(view);
    });
  });

  el<HTMLButtonElement>('btn-cancel-skill').addEventListener('click', () => {
    editingSkillId = null;
    showView('chat');
  });

  el<HTMLButtonElement>('btn-save-skill').addEventListener('click', async () => {
    const name = el<HTMLInputElement>('skill-name-input').value.trim();
    const prompt = el<HTMLTextAreaElement>('skill-prompt-input').value.trim();
    const feedback = el<HTMLDivElement>('skill-feedback');
    if (!name || !prompt) {
      feedback.textContent = 'Preencha o nome e as instrucoes da habilidade.';
      return;
    }

    if (editingSkillId) {
      savedSkills = savedSkills.map((s) =>
        s.id === editingSkillId ? { ...s, name, prompt, updatedAt: Date.now() } : s
      );
      editingSkillId = null;
    } else {
      savedSkills = [
        { id: crypto.randomUUID(), name, prompt, updatedAt: Date.now() },
        ...savedSkills
      ];
    }

    await persistSkills();
    el<HTMLInputElement>('skill-name-input').value = '';
    el<HTMLTextAreaElement>('skill-prompt-input').value = '';
    feedback.textContent = 'Habilidade salva com sucesso.';
  });

  document.querySelectorAll<HTMLButtonElement>('.chip-btn').forEach((chip) => {
    chip.addEventListener('click', () => {
      const prompt = chip.dataset.prompt;
      if (prompt) void handleSendPrompt(prompt);
    });
  });

  el<HTMLButtonElement>('btn-toggle-share').addEventListener('click', () => {
    shareActiveTab = !shareActiveTab;
    if (!shareActiveTab) {
      extraSharedTabs.clear();
    }
    void refreshActiveTabLabel();
  });

  el<HTMLButtonElement>('btn-group-action').addEventListener('click', async () => {
    try {
      if (groupActionMode === 'focus' && lastGroupStatus?.workingTabId) {
        await sendBg({ type: 'FOCUS_TAB', tabId: lastGroupStatus.workingTabId });
      } else if (groupActionMode === 'adopt' && activeTabMeta?.id !== undefined) {
        await sendBg({
          type: 'ACQUIRE_TAB_TO_GROUP',
          tabId: activeTabMeta.id,
          forceStrategy: 'adopt'
        });
      }
      await refreshActiveTabLabel();
    } catch (err) {
      appendChatMessage('system', err instanceof Error ? err.message : String(err), true);
    }
  });

  el<HTMLButtonElement>('btn-group-clean').addEventListener('click', async () => {
    try {
      await sendBg({ type: 'MANAGE_AGENT_GROUP', action: 'close_agent_tabs' });
      await refreshActiveTabLabel();
    } catch (err) {
      appendChatMessage('system', err instanceof Error ? err.message : String(err), true);
    }
  });

  const plusMenu = el<HTMLElement>('plus-menu');
  const skillsMenu = el<HTMLElement>('skills-menu');

  el<HTMLButtonElement>('btn-plus').addEventListener('click', (e) => {
    e.stopPropagation();
    if (plusMenu.classList.contains('hidden')) {
      openPlusMenu(false);
    } else {
      closePlusMenu();
    }
  });
  plusMenu.addEventListener('click', (e) => e.stopPropagation());
  skillsMenu.addEventListener('click', (e) => e.stopPropagation());

  document.addEventListener('click', () => {
    closePlusMenu();
    skillsMenu.classList.add('hidden');
  });

  el<HTMLButtonElement>('plus-more-tabs').addEventListener('click', () => {
    el<HTMLElement>('plus-view-main').classList.add('hidden');
    el<HTMLElement>('plus-view-all-tabs').classList.remove('hidden');
  });

  el<HTMLButtonElement>('plus-back-from-tabs').addEventListener('click', () => {
    el<HTMLElement>('plus-view-all-tabs').classList.add('hidden');
    el<HTMLElement>('plus-view-main').classList.remove('hidden');
  });

  el<HTMLButtonElement>('plus-select-region').addEventListener('click', async () => {
    closePlusMenu();
    try {
      await sendBg({ type: 'START_REGION_SELECT' });
    } catch (err) {
      appendChatMessage('system', err instanceof Error ? err.message : String(err), true, false);
    }
  });

  const fileInput = el<HTMLInputElement>('file-upload-input');
  el<HTMLButtonElement>('plus-upload-files').addEventListener('click', () => {
    closePlusMenu();
    fileInput.click();
  });

  fileInput.addEventListener('change', async () => {
    const files = Array.from(fileInput.files || []);
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.readAsDataURL(file);
        });
        pendingAttachments.push({
          id: crypto.randomUUID(),
          kind: 'image',
          name: file.name,
          dataUrl
        });
      } else {
        const text = await file.text().catch(() => '');
        pendingAttachments.push({
          id: crypto.randomUUID(),
          kind: 'file',
          name: file.name,
          textContent: text.slice(0, 20000)
        });
      }
    }
    fileInput.value = '';
    renderAttachmentsStrip();
  });

  const togglePers = el<HTMLInputElement>('toggle-personalized');
  togglePers.checked = personalizedEnabled;
  togglePers.addEventListener('change', async () => {
    personalizedEnabled = togglePers.checked;
    await chrome.storage.local.set({ [PERSONALIZED_KEY]: personalizedEnabled });
  });

  el<HTMLButtonElement>('plus-new-chat').addEventListener('click', () => {
    closePlusMenu();
    startNewConversation();
  });

  el<HTMLButtonElement>('plus-open-skills').addEventListener('click', () => {
    skillsMenu.classList.add('hidden');
    openAddSkillView();
  });

  const promptInput = el<HTMLTextAreaElement>('prompt-input');
  promptInput.addEventListener('input', () => {
    promptInput.style.height = 'auto';
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 110)}px`;
    updateSendButtonState();

    if (promptInput.value === '/') {
      closePlusMenu();
      renderPlusSkillsMenu();
      skillsMenu.classList.remove('hidden');
    } else if (promptInput.value.endsWith('@')) {
      skillsMenu.classList.add('hidden');
      openPlusMenu(true);
    } else {
      skillsMenu.classList.add('hidden');
    }
  });
  promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendPrompt();
    }
  });

  el<HTMLButtonElement>('btn-send-or-stop').addEventListener('click', () => {
    if (activeAbortController) {
      void handleEmergencyStop();
    } else {
      void handleSendPrompt();
    }
  });

  const bindApprovalBtn = (id: string, decision: 'approve_once' | 'allow_domain' | 'deny') => {
    el<HTMLButtonElement>(id).addEventListener('click', async () => {
      const approval = currentSession.pendingApproval;
      if (!approval) return;
      await sendBg({ type: 'RESOLVE_APPROVAL', approvalId: approval.id, decision });
      currentSession.pendingApproval = null;
      renderApprovalBanner(null);
    });
  };
  bindApprovalBtn('btn-approve-once', 'approve_once');
  bindApprovalBtn('btn-allow-domain', 'allow_domain');
  bindApprovalBtn('btn-deny', 'deny');

  el<HTMLButtonElement>('btn-cloud-focus-tab').addEventListener('click', async () => {
    const notice = currentSession.cloudNotice;
    if (!notice) return;
    await sendBg({ type: 'FOCUS_TAB', tabId: notice.tabId, url: notice.url });
    currentSession.cloudNotice = null;
    renderCloudNoticeBanner(null);
  });

  el<HTMLButtonElement>('btn-cloud-dismiss').addEventListener('click', async () => {
    await sendBg({ type: 'DISMISS_CLOUD_NOTICE' });
    currentSession.cloudNotice = null;
    renderCloudNoticeBanner(null);
  });

  el<HTMLSelectElement>('policy-mode').addEventListener('change', async (e) => {
    const mode = (e.target as HTMLSelectElement).value as AutonomyMode;
    currentSettings = await sendBg<ExtensionSettings>({
      type: 'SAVE_SETTINGS',
      payload: { policy: { ...currentSettings.policy, mode } }
    });
    renderStatus();
  });

  el<HTMLButtonElement>('btn-add-current-host').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.url) return;
    try {
      el<HTMLInputElement>('rule-pattern').value = new URL(tab.url).hostname;
    } catch {
      // ignore
    }
  });

  el<HTMLButtonElement>('btn-add-rule').addEventListener('click', async () => {
    const patternInput = el<HTMLInputElement>('rule-pattern');
    const actionSelect = el<HTMLSelectElement>('rule-action');
    const pattern = patternInput.value.trim().toLowerCase();
    if (!pattern) return;

    const nextRules = [
      ...currentSettings.policy.rules.filter((r) => r.pattern.toLowerCase() !== pattern),
      { pattern, action: actionSelect.value as DomainRuleAction }
    ];
    currentSettings = await sendBg<ExtensionSettings>({
      type: 'SAVE_SETTINGS',
      payload: { policy: { ...currentSettings.policy, rules: nextRules } }
    });
    patternInput.value = '';
    renderRules();
  });

  el<HTMLButtonElement>('btn-save-bridge').addEventListener('click', async () => {
    const pairingToken = el<HTMLInputElement>('bridge-token').value.trim();
    const transport = el<HTMLSelectElement>('bridge-transport').value as BridgeTransportMode;
    currentSettings = await sendBg<ExtensionSettings>({
      type: 'SAVE_SETTINGS',
      payload: {
        bridge: {
          ...currentSettings.bridge,
          transport,
          wsUrl: el<HTMLInputElement>('bridge-ws-url').value.trim(),
          pairingToken,
          enabled: Boolean(pairingToken) || transport === 'native'
        }
      }
    });
    currentSession = await sendBg<RuntimeSessionState>({
      type: currentSettings.bridge.enabled ? 'CONNECT_BRIDGE' : 'DISCONNECT_BRIDGE'
    });
    renderStatus();
  });

  el<HTMLButtonElement>('btn-toggle-bridge').addEventListener('click', async () => {
    currentSession = await sendBg<RuntimeSessionState>({
      type: currentSession.bridgeConnected ? 'DISCONNECT_BRIDGE' : 'CONNECT_BRIDGE'
    });
    renderStatus();
  });

  el<HTMLButtonElement>('btn-clear-audit').addEventListener('click', async () => {
    currentSession = await sendBg<RuntimeSessionState>({ type: 'CLEAR_AUDIT' });
    renderAudit(currentSession.auditLog);
  });

  el<HTMLButtonElement>('btn-oauth-login').addEventListener('click', () => {
    void sendBg({ type: 'START_OAUTH' });
  });

  el<HTMLButtonElement>('btn-open-manual-token').addEventListener('click', () => {
    showView('painel');
  });

  el<HTMLButtonElement>('btn-oauth-reconnect').addEventListener('click', () => {
    const typedOrigin = el<HTMLInputElement>('painel-url').value.trim();
    void sendBg({ type: 'START_OAUTH', baseUrl: typedOrigin || undefined });
  });

  el<HTMLButtonElement>('btn-disconnect-painel').addEventListener('click', async () => {
    currentSettings = await sendBg<ExtensionSettings>({ type: 'DISCONNECT_CLOUD_ACCOUNT' });
    populateForms();
    syncHeroVsFeed();
    renderStatus();
    el<HTMLDivElement>('painel-feedback').textContent = 'Conta desconectada com sucesso.';
    showView('chat');
  });

  el<HTMLButtonElement>('btn-save-painel').addEventListener('click', async () => {
    const deviceAlias = el<HTMLInputElement>('painel-device-alias').value.trim();
    currentSettings = await sendBg<ExtensionSettings>({
      type: 'SAVE_SETTINGS',
      payload: {
        painelAgy: {
          baseUrl: el<HTMLInputElement>('painel-url').value.trim(),
          apiToken: el<HTMLInputElement>('painel-token').value.trim(),
          selectedModel: HUBAGY_MODEL_ID,
          deviceAlias
        }
      }
    });
    populateForms();
    syncHeroVsFeed();
    renderStatus();
    el<HTMLDivElement>('painel-feedback').textContent = 'Configuracoes salvas com sucesso.';
  });

  el<HTMLButtonElement>('btn-toggle-primary-browser').addEventListener('click', async () => {
    const feedback = el<HTMLDivElement>('painel-feedback');
    const localDeviceId = currentSettings.painelAgy?.deviceId || currentSession.deviceId || '';
    const isCurrentlyPrimary = Boolean(localDeviceId && currentSession.primaryDeviceId === localDeviceId);
    const deviceAlias = el<HTMLInputElement>('painel-device-alias').value.trim() || currentSettings.painelAgy?.deviceAlias || '';
    const toggleBtn = el<HTMLButtonElement>('btn-toggle-primary-browser');
    toggleBtn.disabled = true;
    try {
      const res = await sendBg<{ settings: ExtensionSettings; session: RuntimeSessionState }>({
        type: 'SET_PRIMARY_BROWSER',
        clear: isCurrentlyPrimary,
        deviceAlias
      });
      currentSettings = res.settings;
      currentSession = res.session;
      populateForms();
      renderStatus();
      feedback.textContent = isCurrentlyPrimary
        ? 'Navegador principal removido (modo automatico).'
        : `"${currentSettings.painelAgy.deviceAlias || 'Este navegador'}" definido como navegador principal.`;
    } catch (err) {
      feedback.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      toggleBtn.disabled = false;
    }
  });

  el<HTMLButtonElement>('btn-test-painel').addEventListener('click', async () => {
    const feedback = el<HTMLDivElement>('painel-feedback');
    const baseUrl = el<HTMLInputElement>('painel-url').value.trim();
    const apiToken = el<HTMLInputElement>('painel-token').value.trim();
    feedback.textContent = 'Conectando...';
    try {
      await fetchPainelModels(baseUrl, apiToken);
      feedback.textContent = `Conexao OK. ${HUBAGY_MODEL_LABEL} pronta.`;
    } catch (err) {
      feedback.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  chrome.tabs.onActivated.addListener(() => {
    void refreshActiveTabLabel();
  });
  chrome.tabs.onUpdated.addListener((_tabId, info) => {
    if (info.title || info.status === 'complete' || info.groupId !== undefined) {
      void refreshActiveTabLabel();
    }
  });
  chrome.tabs.onRemoved.addListener(() => {
    void refreshActiveTabLabel();
  });
  chrome.tabGroups?.onUpdated?.addListener(() => {
    void refreshActiveTabLabel();
  });
  chrome.tabGroups?.onRemoved?.addListener(() => {
    void refreshActiveTabLabel();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'PENDING_APPROVAL_UPDATED') {
      currentSession.pendingApproval = message.payload as PendingApproval | null;
      renderApprovalBanner(currentSession.pendingApproval);
    } else if (message?.type === 'CLOUD_NOTICE_UPDATED') {
      currentSession.cloudNotice = message.payload as CloudNoticePayload | null;
      renderCloudNoticeBanner(currentSession.cloudNotice);
    } else if (message?.type === 'AUDIT_UPDATED') {
      currentSession.auditLog = message.payload as AuditEntry[];
      renderAudit(currentSession.auditLog);
    } else if (message?.type === 'SESSION_UPDATED') {
      currentSession = message.payload as RuntimeSessionState;
      renderApprovalBanner(currentSession.pendingApproval);
      renderCloudNoticeBanner(currentSession.cloudNotice);
      renderAudit(currentSession.auditLog);
      renderHeroGreeting();
      renderStatus();
    } else if (message?.type === 'SETTINGS_UPDATED') {
      currentSettings = message.payload as ExtensionSettings;
      populateForms();
      syncHeroVsFeed();
      renderRules();
      renderStatus();
    } else if (message?.type === 'REGION_CAPTURED') {
      const payload = message.payload as {
        rect: { x: number; y: number; width: number; height: number; dpr?: number };
        extractedText?: string;
        pageUrl?: string;
        pageTitle?: string;
        fullScreenshotDataUrl?: string;
      };
      void (async () => {
        const cropped = payload.fullScreenshotDataUrl
          ? await cropScreenshotToDataUrl(payload.fullScreenshotDataUrl, payload.rect)
          : '';
        pendingAttachments.push({
          id: crypto.randomUUID(),
          kind: 'region',
          name: `Recorte (${payload.pageTitle || 'pagina'})`,
          dataUrl: cropped || undefined,
          textContent: payload.extractedText || '',
          pageUrl: payload.pageUrl,
          pageTitle: payload.pageTitle
        });
        renderAttachmentsStrip();
      })();
    }
  });
}

async function init(): Promise<void> {
  const [data, persData] = await Promise.all([
    sendBg<{ settings: ExtensionSettings; session: RuntimeSessionState }>({ type: 'GET_STATE' }),
    chrome.storage.local.get(PERSONALIZED_KEY),
    loadSavedConversations(),
    loadSavedSkills()
  ]);
  if (typeof persData[PERSONALIZED_KEY] === 'boolean') {
    personalizedEnabled = persData[PERSONALIZED_KEY];
  }

  currentSettings = data.settings;
  currentSession = data.session;

  populateForms();
  renderRules();
  renderSkillsList();
  renderPlusSkillsMenu();
  renderAudit(currentSession.auditLog);
  renderApprovalBanner(currentSession.pendingApproval);
  renderCloudNoticeBanner(currentSession.cloudNotice);
  renderStatus();
  renderMenuConversations();
  syncHeroVsFeed();
  updateSendButtonState();
  await refreshActiveTabLabel();
  bindEvents();
}

void init();
