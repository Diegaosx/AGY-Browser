import {
  ALLOWED_WEB_PROTOCOLS,
  isHardBlockedHost,
  validateSafeWebUrl
} from './safety.js';
import { TOOL_RISK_MAP, type ToolRiskLevel } from './tools.js';

export type AutonomyMode = 'readonly' | 'assisted' | 'autonomous';
export type DomainRuleAction = 'allow' | 'ask' | 'block';

export interface DomainRule {
  pattern: string;
  action: DomainRuleAction;
  note?: string;
}

export interface SecurityPolicyConfig {
  mode: AutonomyMode;
  rules: DomainRule[];
}

export interface PolicyEvaluation {
  decision: DomainRuleAction;
  reason: string;
  hostname: string;
  risk: ToolRiskLevel;
  hardBlocked?: boolean;
}

export const PROTECTED_PROTOCOLS = [
  'chrome:',
  'chrome-extension:',
  'edge:',
  'brave:',
  'about:',
  'devtools:',
  'view-source:',
  'javascript:',
  'data:',
  'vbscript:',
  'file:'
];

export const DEFAULT_SECURITY_POLICY: SecurityPolicyConfig = {
  mode: 'assisted',
  rules: [
    { pattern: 'localhost', action: 'allow', note: 'Desenvolvimento local' },
    { pattern: '127.0.0.1', action: 'allow', note: 'Loopback local' }
  ]
};

/**
 * Normaliza uma URL e extrai protocolo e hostname em minusculo.
 */
export function parseUrlTarget(rawUrl?: string): { protocol: string; hostname: string } {
  if (!rawUrl || !rawUrl.trim()) {
    return { protocol: '', hostname: '' };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    return {
      protocol: parsed.protocol.toLowerCase(),
      hostname: parsed.hostname.toLowerCase()
    };
  } catch {
    return { protocol: '', hostname: rawUrl.trim().toLowerCase() };
  }
}

/**
 * Verifica se um hostname corresponde a um padrao exato ou wildcard (*.dominio.com).
 */
export function matchDomainPattern(hostname: string, rawPattern: string): boolean {
  const host = hostname.trim().toLowerCase();
  const pattern = rawPattern.trim().toLowerCase();
  if (!host || !pattern) return false;

  if (pattern.startsWith('*.')) {
    const base = pattern.slice(2);
    return host === base || host.endsWith('.' + base);
  }

  return host === pattern || host.endsWith('.' + pattern);
}

/**
 * Avalia se uma ferramenta pode rodar imediatamente, exige aprovacao no Side Panel ou esta bloqueada.
 */
export function evaluateToolPermission(
  toolName: string,
  targetUrl: string | undefined,
  policy: SecurityPolicyConfig
): PolicyEvaluation {
  const risk: ToolRiskLevel = TOOL_RISK_MAP[toolName] ?? 'interact';
  const { protocol, hostname } = parseUrlTarget(targetUrl);

  // Validacao estrita de URL para ferramentas de navegacao.
  if ((toolName === 'navigate' || toolName === 'tabs_create') && targetUrl && targetUrl !== 'about:blank') {
    const urlCheck = validateSafeWebUrl(targetUrl);
    if (!urlCheck.allowed) {
      return {
        decision: 'block',
        reason: urlCheck.reason || 'URL bloqueada pela politica de seguranca.',
        hostname,
        risk,
        hardBlocked: true
      };
    }
  }

  // Nunca permite automacao em protocolos internos/perigosos.
  if (protocol && (!ALLOWED_WEB_PROTOCOLS.includes(protocol as 'http:' | 'https:') || PROTECTED_PROTOCOLS.includes(protocol))) {
    if (toolName !== 'tabs_context' && !(toolName === 'tabs_create' && targetUrl === 'about:blank')) {
      return {
        decision: 'block',
        reason: `Protocolo protegido (${protocol}) bloqueado por seguranca.`,
        hostname,
        risk,
        hardBlocked: true
      };
    }
  }

  // Bloqueio permanente e inviolavel para bancos, corretoras e meios de pagamento.
  if (hostname && isHardBlockedHost(hostname)) {
    return {
      decision: 'block',
      reason: `Dominio financeiro ou sensivel "${hostname}" bloqueado permanentemente por seguranca.`,
      hostname,
      risk,
      hardBlocked: true
    };
  }

  // Regras explicitas por dominio tem precedencia na ordem block -> allow -> ask.
  const matchedRules = policy.rules.filter((rule) => matchDomainPattern(hostname, rule.pattern));
  const blockedRule = matchedRules.find((rule) => rule.action === 'block');
  if (blockedRule) {
    return {
      decision: 'block',
      reason: `Dominio bloqueado pela regra "${blockedRule.pattern}".`,
      hostname,
      risk
    };
  }

  if (policy.mode === 'readonly' && risk !== 'read') {
    return {
      decision: 'block',
      reason: `Modo somente leitura ativo: ferramenta "${toolName}" (${risk}) bloqueada.`,
      hostname,
      risk
    };
  }

  if (risk === 'read') {
    return {
      decision: 'allow',
      reason: 'Operacao somente leitura liberada.',
      hostname,
      risk
    };
  }

  const askRule = matchedRules.find((rule) => rule.action === 'ask');
  if (askRule) {
    return {
      decision: 'ask',
      reason: `Regra de dominio "${askRule.pattern}" exige aprovacao no Side Panel.`,
      hostname,
      risk
    };
  }

  const allowRule = matchedRules.find((rule) => rule.action === 'allow');
  if (allowRule) {
    return {
      decision: 'allow',
      reason: `Dominio permitido pela regra "${allowRule.pattern}".`,
      hostname,
      risk
    };
  }

  if (policy.mode === 'autonomous') {
    return {
      decision: 'allow',
      reason: 'Modo autonomo ativo.',
      hostname,
      risk
    };
  }

  return {
    decision: 'ask',
    reason: `Modo assistido: confirme "${toolName}"${hostname ? ` em ${hostname}` : ''}.`,
    hostname,
    risk
  };
}
