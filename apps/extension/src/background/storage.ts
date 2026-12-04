import {
  DEFAULT_BRIDGE_CONFIG,
  DEFAULT_PAINEL_AGY_CONFIG,
  DEFAULT_SECURITY_POLICY,
  type AuditEntry,
  type ExtensionSettings,
  type RuntimeSessionState
} from '@agy-browser/shared';

const SETTINGS_KEY = 'agy_settings_v1';
const SESSION_KEY = 'agy_session_v1';
const MAX_AUDIT_ENTRIES = 80;

function detectDefaultDeviceAlias(): string {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Brave/i.test(ua)
      ? 'Brave'
      : 'Chrome';
  if (/Windows/i.test(ua)) return `${browser} Windows`;
  if (/Macintosh|Mac OS X/i.test(ua)) return `${browser} Mac`;
  if (/Linux/i.test(ua)) return `${browser} Linux`;
  return browser;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  painelAgy: { ...DEFAULT_PAINEL_AGY_CONFIG },
  bridge: { ...DEFAULT_BRIDGE_CONFIG },
  policy: {
    mode: DEFAULT_SECURITY_POLICY.mode,
    rules: [...DEFAULT_SECURITY_POLICY.rules]
  }
};

export const DEFAULT_SESSION: RuntimeSessionState = {
  bridgeConnected: false,
  bridgeTransport: 'disconnected',
  cloudConnected: false,
  primaryDeviceId: null,
  primaryDeviceAlias: null,
  agentRunning: false,
  pendingApproval: null,
  cloudNotice: null,
  auditLog: [],
  tabGroupId: null
};

const DEPRECATED_MODELS = new Set(['gemini-3.8-flash', 'gemini-3.8-flash-high']);

export async function getSettings(): Promise<ExtensionSettings> {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = result[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined;
  const painelAgy = { ...DEFAULT_SETTINGS.painelAgy, ...(raw?.painelAgy || {}) };
  let needsPersist = false;
  if (!painelAgy.selectedModel || DEPRECATED_MODELS.has(painelAgy.selectedModel)) {
    painelAgy.selectedModel = DEFAULT_SETTINGS.painelAgy.selectedModel;
  }
  if (!painelAgy.deviceId || !String(painelAgy.deviceId).trim()) {
    painelAgy.deviceId = `dev-${crypto.randomUUID()}`;
    needsPersist = true;
  }
  if (!painelAgy.deviceAlias || !String(painelAgy.deviceAlias).trim()) {
    painelAgy.deviceAlias = detectDefaultDeviceAlias();
    needsPersist = true;
  }
  const normalized: ExtensionSettings = {
    painelAgy,
    bridge: { ...DEFAULT_SETTINGS.bridge, ...(raw?.bridge || {}) },
    policy: {
      mode: raw?.policy?.mode || DEFAULT_SETTINGS.policy.mode,
      rules: Array.isArray(raw?.policy?.rules) ? raw.policy.rules : [...DEFAULT_SETTINGS.policy.rules]
    }
  };
  if (needsPersist) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: normalized });
  }
  return normalized;
}

export async function saveSettings(partial: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await getSettings();
  const nextPainel = { ...current.painelAgy, ...(partial.painelAgy || {}) };
  if (!nextPainel.deviceId || !String(nextPainel.deviceId).trim()) {
    nextPainel.deviceId = current.painelAgy.deviceId || `dev-${crypto.randomUUID()}`;
  }
  if (!nextPainel.deviceAlias || !String(nextPainel.deviceAlias).trim()) {
    nextPainel.deviceAlias = current.painelAgy.deviceAlias || detectDefaultDeviceAlias();
  } else {
    nextPainel.deviceAlias = String(nextPainel.deviceAlias).trim().slice(0, 60);
  }
  const next: ExtensionSettings = {
    painelAgy: nextPainel,
    bridge: { ...current.bridge, ...(partial.bridge || {}) },
    policy: partial.policy ? { ...current.policy, ...partial.policy } : current.policy
  };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function getSessionState(): Promise<RuntimeSessionState> {
  const result = await chrome.storage.session.get(SESSION_KEY);
  const raw = result[SESSION_KEY] as Partial<RuntimeSessionState> | undefined;
  return {
    ...DEFAULT_SESSION,
    ...(raw || {}),
    auditLog: Array.isArray(raw?.auditLog) ? raw.auditLog : []
  };
}

export async function updateSessionState(
  updater: Partial<RuntimeSessionState> | ((prev: RuntimeSessionState) => RuntimeSessionState)
): Promise<RuntimeSessionState> {
  const prev = await getSessionState();
  const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
  await chrome.storage.session.set({ [SESSION_KEY]: next });
  return next;
}

export async function appendAuditEntry(entry: AuditEntry): Promise<RuntimeSessionState> {
  return updateSessionState((prev) => ({
    ...prev,
    auditLog: [entry, ...prev.auditLog].slice(0, MAX_AUDIT_ENTRIES)
  }));
}
