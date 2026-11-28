import type {
  AuditEntry,
  AutonomyMode,
  BridgeTransportMode,
  DomainRule,
  DomainRuleAction,
  ExtensionSettings,
  PendingApproval,
  RuntimeSessionState
} from '@agy-browser/shared';
import { BUILTIN_PAINEL_MODELS, fetchPainelModels, runPainelAgyAgentLoop } from './painel-agy-client.js';

let currentSettings: ExtensionSettings;
let currentSession: RuntimeSessionState;
let activeAbortController: AbortController | null = null;

async function sendBg<T = unknown>(message: Record<string, unknown>): Promise<T> {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) {
    throw new Error(response?.error || 'Falha na comunicacao com o service worker.');
  }
  return response.data as T;
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Elemento #${id} nao encontrado.`);
  return node as T;
}

function appendChatMessage(kind: 'user' | 'assistant' | 'tool' | 'system', text: string, isError = false): void {
  const feed = el<HTMLDivElement>('chat-feed');
  const div = document.createElement('div');
  div.className = `msg msg-${kind}${isError ? ' err' : ''}`;
  div.textContent = text;
  feed.appendChild(div);
  feed.scrollTop = feed.scrollHeight;
}

function renderStatus(): void {
  const bridgeBadge = el<HTMLSpanElement>('bridge-status');
  if (currentSession.bridgeConnected) {
    bridgeBadge.textContent =
      currentSession.bridgeTransport === 'native' ? 'MCP Native' : 'MCP WebSocket';
    bridgeBadge.className = 'pill pill-ok';
  } else {
    bridgeBadge.textContent = 'MCP Offline';
    bridgeBadge.className = 'pill pill-off';
  }

  const modeBadge = el<HTMLSpanElement>('mode-badge');
  const modeLabel: Record<AutonomyMode, string> = {
    assisted: 'Assistido',
    readonly: 'Somente Leitura',
    autonomous: 'Autonomo'
  };
  modeBadge.textContent = modeLabel[currentSettings.policy.mode];

  el<HTMLSpanElement>('active-model-label').textContent =
    `Modelo: ${currentSettings.painelAgy.selectedModel || 'gemini-4-hydrogen-high'}`;

  const errBox = el<HTMLDivElement>('bridge-error');
  if (currentSession.lastBridgeError && !currentSession.bridgeConnected) {
    errBox.textContent = currentSession.lastBridgeError;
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

  el<HTMLInputElement>('painel-url').value = currentSettings.painelAgy.baseUrl;
  el<HTMLInputElement>('painel-token').value = currentSettings.painelAgy.apiToken;
  const modelSelect = el<HTMLSelectElement>('painel-model');
  const wanted = currentSettings.painelAgy.selectedModel;
  if (wanted && !Array.from(modelSelect.options).some((o) => o.value === wanted)) {
    const opt = document.createElement('option');
    opt.value = wanted;
    opt.textContent = wanted;
    modelSelect.appendChild(opt);
  }
  modelSelect.value = wanted;
}

async function handleSendPrompt(): Promise<void> {
  const input = el<HTMLTextAreaElement>('prompt-input');
  const prompt = input.value.trim();
  if (!prompt || activeAbortController) return;

  input.value = '';
  appendChatMessage('user', prompt);

  const sendBtn = el<HTMLButtonElement>('btn-send');
  sendBtn.disabled = true;
  activeAbortController = new AbortController();
  await sendBg({ type: 'SET_AGENT_RUNNING', running: true }).catch(() => {});

  try {
    await runPainelAgyAgentLoop(currentSettings.painelAgy, prompt, {
      signal: activeAbortController.signal,
      onStepText: (text) => appendChatMessage('assistant', text),
      onToolStart: (tool, args) => appendChatMessage('tool', `Executando ${tool} ${JSON.stringify(args)}`),
      onToolResult: (tool, ok, summary) => {
        if (!ok) {
          appendChatMessage('tool', `${tool} -> ERRO: ${summary}`, true);
          return;
        }
        try {
          const parsed = JSON.parse(summary) as Record<string, unknown>;
          if (tool === 'tabs_context' && Array.isArray(parsed.tabs)) {
            appendChatMessage('tool', `tabs_context -> OK (${parsed.tabs.length} aba(s) visiveis)`);
            return;
          }
          if (tool === 'read_page' && typeof parsed.elementCount === 'number') {
            appendChatMessage('tool', `read_page -> OK (${parsed.elementCount} elementos)`);
            return;
          }
        } catch {
          // Resumo textual ou truncado segue abaixo.
        }
        appendChatMessage('tool', `${tool} -> OK: ${summary.slice(0, 140)}`);
      },
      executeTool: async (tool, args) => {
        return await sendBg({ type: 'RUN_TOOL', tool, args });
      }
    });
  } catch (err) {
    appendChatMessage('tool', err instanceof Error ? err.message : String(err), true);
  } finally {
    activeAbortController = null;
    sendBtn.disabled = false;
    await sendBg({ type: 'SET_AGENT_RUNNING', running: false }).catch(() => {});
  }
}

function setupTabs(): void {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'));
  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      tabs.forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll<HTMLElement>('.panel').forEach((panel) => {
        panel.classList.toggle('active', panel.id === `tab-${target}`);
      });
    });
  });
}

function bindEvents(): void {
  setupTabs();

  el<HTMLButtonElement>('btn-send').addEventListener('click', () => {
    void handleSendPrompt();
  });

  el<HTMLTextAreaElement>('prompt-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSendPrompt();
    }
  });

  el<HTMLButtonElement>('btn-clear-chat').addEventListener('click', () => {
    el<HTMLDivElement>('chat-feed').innerHTML = '';
  });

  el<HTMLButtonElement>('btn-stop').addEventListener('click', async () => {
    activeAbortController?.abort();
    currentSession = await sendBg<RuntimeSessionState>({ type: 'EMERGENCY_STOP' });
    renderApprovalBanner(null);
    renderStatus();
    appendChatMessage('system', 'Execucao interrompida imediatamente.');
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
      const host = new URL(tab.url).hostname;
      el<HTMLInputElement>('rule-pattern').value = host;
    } catch {
      // ignore non-http URLs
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
    currentSettings = await sendBg<ExtensionSettings>({
      type: 'SAVE_SETTINGS',
      payload: {
        bridge: {
          ...currentSettings.bridge,
          transport: el<HTMLSelectElement>('bridge-transport').value as BridgeTransportMode,
          wsUrl: el<HTMLInputElement>('bridge-ws-url').value.trim(),
          pairingToken: el<HTMLInputElement>('bridge-token').value.trim()
        }
      }
    });
    currentSession = await sendBg<RuntimeSessionState>({ type: 'CONNECT_BRIDGE' });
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

  el<HTMLButtonElement>('btn-save-painel').addEventListener('click', async () => {
    currentSettings = await sendBg<ExtensionSettings>({
      type: 'SAVE_SETTINGS',
      payload: {
        painelAgy: {
          baseUrl: el<HTMLInputElement>('painel-url').value.trim(),
          apiToken: el<HTMLInputElement>('painel-token').value.trim(),
          selectedModel: el<HTMLSelectElement>('painel-model').value
        }
      }
    });
    el<HTMLDivElement>('painel-feedback').textContent = 'Credenciais salvas com sucesso.';
    renderStatus();
  });

  el<HTMLButtonElement>('btn-test-painel').addEventListener('click', async () => {
    const feedback = el<HTMLDivElement>('painel-feedback');
    const baseUrl = el<HTMLInputElement>('painel-url').value.trim();
    const apiToken = el<HTMLInputElement>('painel-token').value.trim();
    feedback.textContent = 'Conectando ao Painel AGY...';
    try {
      const remoteModels = await fetchPainelModels(baseUrl, apiToken);
      const select = el<HTMLSelectElement>('painel-model');
      const previousSelected = select.value;

      const merged = new Map<string, string>();
      for (const m of BUILTIN_PAINEL_MODELS) {
        merged.set(m.id, m.label || m.id);
      }
      for (const m of remoteModels) {
        if (m.id && !merged.has(m.id)) {
          merged.set(m.id, m.label || m.id);
        }
      }

      select.innerHTML = '';
      for (const [id, label] of merged.entries()) {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = label;
        select.appendChild(opt);
      }

      if (previousSelected && merged.has(previousSelected)) {
        select.value = previousSelected;
      }

      feedback.textContent = `Conexao OK. ${merged.size} modelos disponiveis (${remoteModels.length} do servidor).`;
    } catch (err) {
      feedback.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'PENDING_APPROVAL_UPDATED') {
      currentSession.pendingApproval = message.payload as PendingApproval | null;
      renderApprovalBanner(currentSession.pendingApproval);
    } else if (message?.type === 'AUDIT_UPDATED') {
      currentSession.auditLog = message.payload as AuditEntry[];
      renderAudit(currentSession.auditLog);
    } else if (message?.type === 'SESSION_UPDATED') {
      currentSession = message.payload as RuntimeSessionState;
      renderApprovalBanner(currentSession.pendingApproval);
      renderAudit(currentSession.auditLog);
      renderStatus();
    } else if (message?.type === 'SETTINGS_UPDATED') {
      currentSettings = message.payload as ExtensionSettings;
      renderRules();
      renderStatus();
    }
  });
}

async function init(): Promise<void> {
  const data = await sendBg<{ settings: ExtensionSettings; session: RuntimeSessionState }>({
    type: 'GET_STATE'
  });
  currentSettings = data.settings;
  currentSession = data.session;

  populateForms();
  renderRules();
  renderAudit(currentSession.auditLog);
  renderApprovalBanner(currentSession.pendingApproval);
  renderStatus();
  bindEvents();
}

void init();
