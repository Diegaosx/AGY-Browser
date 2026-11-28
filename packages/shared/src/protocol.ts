import type { AutonomyMode, DomainRule, SecurityPolicyConfig } from './policy.js';

export type BridgeTransportMode = 'hybrid' | 'websocket' | 'native';

export interface RpcRequest {
  id: string;
  type: 'tool_call' | 'ping' | 'pong' | 'handshake';
  tool?: string;
  args?: Record<string, unknown>;
  token?: string;
  clientName?: string;
  version?: string;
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
  agentRunning: boolean;
  pendingApproval: PendingApproval | null;
  auditLog: AuditEntry[];
  tabGroupId: number | null;
}

export const DEFAULT_PAINEL_AGY_CONFIG: PainelAgyConfig = {
  baseUrl: 'https://app.hubagy.com',
  apiToken: '',
  selectedModel: 'gemini-4-hydrogen-medium'
};

export const DEFAULT_BRIDGE_CONFIG: BridgeConfig = {
  transport: 'hybrid',
  wsUrl: 'ws://127.0.0.1:17345',
  pairingToken: '',
  nativeHostName: 'com.agy.browser.host',
  enabled: true
};

export type { AutonomyMode, DomainRule, SecurityPolicyConfig };
