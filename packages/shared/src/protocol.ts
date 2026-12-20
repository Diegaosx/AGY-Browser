import type { AutonomyMode, DomainRule, SecurityPolicyConfig } from './policy.js';

export type BridgeTransportMode = 'hybrid' | 'websocket' | 'native';

export interface CloudNoticePayload {
  level?: 'human_checkpoint' | 'approval_required' | 'security_blocked' | 'info';
  actionType?: string;
  title: string;
  description: string;
  url?: string;
  tabId?: number;
  createdAt?: number;
}

export interface ExtensionNoticePayload {
  type: 'extension_notice';
  level: 'approval_required' | 'security_blocked' | 'human_checkpoint' | 'info';
  approvalId?: string;
  tool?: string;
  hostname?: string;
  url?: string;
  reason: string;
  tabId?: number;
}

export interface RpcRequest {
  id: string;
  type:
    | 'tool_call'
    | 'ping'
    | 'pong'
    | 'handshake'
    | 'focus_tab'
    | 'resolve_approval'
    | 'cloud_notice'
    | 'device_update'
    | 'device_preference_updated';
  tool?: string;
  args?: Record<string, unknown>;
  token?: string;
  clientName?: string;
  version?: string;
  deviceId?: string;
  deviceAlias?: string;
  setPrimary?: boolean;
  clearPrimary?: boolean;
  primaryDeviceId?: string | null;
  primaryDeviceAlias?: string | null;
  tabId?: number;
  url?: string;
  approvalId?: string;
  decision?: 'approve_once' | 'allow_domain' | 'deny';
  level?: CloudNoticePayload['level'];
  actionType?: string;
  title?: string;
  description?: string;
}

export interface RpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface PendingApproval {
  id: string;
  source: 'sidepanel' | 'mcp' | 'cloud';
  tool: string;
  args: Record<string, unknown>;
  url: string;
  hostname: string;
  reason: string;
  createdAt: number;
}

export interface AuditEntry {
  id: string;
  timestamp: number;
  source: 'sidepanel' | 'mcp' | 'cloud';
  tool: string;
  hostname: string;
  status: 'allowed' | 'approved' | 'denied' | 'blocked' | 'error';
  detail?: string;
  durationMs?: number;
}

export interface PainelAgyConfig {
  baseUrl: string;
  apiToken: string;
  selectedModel: string;
  userName?: string;
  deviceId?: string;
  deviceAlias?: string;
}

export interface BridgeConfig {
  transport: BridgeTransportMode;
  wsUrl: string;
  pairingToken: string;
  nativeHostName: string;
  enabled: boolean;
}

export interface ExtensionSettings {
  painelAgy: PainelAgyConfig;
  bridge: BridgeConfig;
  policy: SecurityPolicyConfig;
}

export interface RuntimeSessionState {
  bridgeConnected: boolean;
  bridgeTransport: 'websocket' | 'native' | 'disconnected';
  lastBridgeError?: string;
  cloudConnected?: boolean;
  cloudError?: string;
  userName?: string;
  deviceId?: string;
  deviceAlias?: string;
  primaryDeviceId?: string | null;
  primaryDeviceAlias?: string | null;
  agentRunning: boolean;
  pendingApproval: PendingApproval | null;
  cloudNotice?: CloudNoticePayload | null;
  auditLog: AuditEntry[];
  tabGroupId: number | null;
  workingTabId: number | null;
}

export const DEFAULT_PAINEL_AGY_CONFIG: PainelAgyConfig = {
  baseUrl: 'https://app.hubagy.com/',
  apiToken: '',
  selectedModel: 'hubagy-auto',
  userName: '',
  deviceId: '',
  deviceAlias: ''
};

export const DEFAULT_BRIDGE_CONFIG: BridgeConfig = {
  transport: 'hybrid',
  wsUrl: 'ws://127.0.0.1:17345',
  pairingToken: '',
  nativeHostName: 'com.agy.browser.host',
  enabled: false
};

export type { AutonomyMode, DomainRule, SecurityPolicyConfig };
