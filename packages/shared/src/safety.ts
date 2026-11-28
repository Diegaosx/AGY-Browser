/**
 * Camada inviolavel de seguranca e conformidade juridica do AGY Browser.
 * Regras aqui definidas NAO podem ser sobrescritas por modo autonomo nem por allowlist do usuario.
 */

export const ALLOWED_WEB_PROTOCOLS = ['http:', 'https:'] as const;

/**
 * Dominios financeiros, bancarios, corretoras, carteiras cripto e gateways de pagamento
 * bloqueados de forma permanente para proteger saldos e dados criticos do usuario.
 */
export const HARD_BLOCKED_DOMAINS: readonly string[] = [
  // Bancos e fintechs Brasil
  'itau.com.br',
  '*.itau.com.br',
  'bradesco.com.br',
  '*.bradesco.com.br',
  'bb.com.br',
  '*.bb.com.br',
  'caixa.gov.br',
  '*.caixa.gov.br',
  'santander.com.br',
  '*.santander.com.br',
  'nubank.com.br',
  '*.nubank.com.br',
  'inter.co',
  '*.inter.co',
  'bancointer.com.br',
  '*.bancointer.com.br',
  'c6bank.com.br',
  '*.c6bank.com.br',
  'btgpactual.com',
  '*.btgpactual.com',
  'sicredi.com.br',
  '*.sicredi.com.br',
  'sicoob.com.br',
  '*.sicoob.com.br',
  'safra.com.br',
  '*.safra.com.br',
  'banrisul.com.br',
  '*.banrisul.com.br',
  'original.com.br',
  '*.original.com.br',
  'neon.com.br',
  '*.neon.com.br',
  'pagbank.com.br',
  '*.pagbank.com.br',
  'pagseguro.uol.com.br',
  '*.pagseguro.uol.com.br',
  'mercadopago.com.br',
  '*.mercadopago.com.br',
  'mercadopago.com',
  '*.mercadopago.com',
  'picpay.com',
  '*.picpay.com',
  'stone.com.br',
  '*.stone.com.br',
  'asaas.com',
  '*.asaas.com',
  'next.me',
  '*.next.me',
  // Bancos e pagamentos internacionais
  'chase.com',
  '*.chase.com',
  'bankofamerica.com',
  '*.bankofamerica.com',
  'wellsfargo.com',
  '*.wellsfargo.com',
  'citibank.com',
  '*.citibank.com',
  'hsbc.com',
  '*.hsbc.com',
  'revolut.com',
  '*.revolut.com',
  'wise.com',
  '*.wise.com',
  'paypal.com',
  '*.paypal.com',
  'venmo.com',
  '*.venmo.com',
  'stripe.com',
  '*.stripe.com',
  'adyen.com',
  '*.adyen.com',
  // Corretoras e cripto
  'xpi.com.br',
  '*.xpi.com.br',
  'rico.com.vc',
  '*.rico.com.vc',
  'clear.com.br',
  '*.clear.com.br',
  'nuinvest.com.br',
  '*.nuinvest.com.br',
  'avenue.us',
  '*.avenue.us',
  'binance.com',
  '*.binance.com',
  'coinbase.com',
  '*.coinbase.com',
  'mercadobitcoin.com.br',
  '*.mercadobitcoin.com.br',
  'kraken.com',
  '*.kraken.com',
  'bybit.com',
  '*.bybit.com',
  'okx.com',
  '*.okx.com',
  'robinhood.com',
  '*.robinhood.com',
  'schwab.com',
  '*.schwab.com',
  'fidelity.com',
  '*.fidelity.com'
];

const FINANCIAL_HOST_PREFIXES = [
  'internetbanking.',
  'ibanking.',
  'bankline.',
  'ebanking.',
  'netbanking.',
  'homebroker.',
  'pix.',
  'wallet.'
];

export interface SafetyCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface ElementActionContext {
  tag?: string;
  type?: string;
  role?: string;
  text?: string;
  ariaLabel?: string;
  title?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
  containerText?: string;
  pageUrl?: string;
  pageTitle?: string;
}

const DESTRUCTIVE_ACTION_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(delete|remove|destroy|purge|erase|drop|apagar|excluir|deletar|remover|limpar)\b[\s\S]{0,40}\b(repo|repository|repositories|repositorio|repositorios|organization|organizacao|project|projeto|database|banco de dados|table|tabela|workspace|cluster|servidor|server|account|conta|user|usuario)\b/i,
    reason: 'Bloqueio permanente: exclusao de repositorio, conta, projeto ou infraestrutura nao e permitida.'
  },
  {
    pattern: /\b(delete|apagar|excluir|deletar|esvaziar|empty|purge)\b[\s\S]{0,35}\b(all|todos|todas|forever|permanentemente|permanently|trash|lixeira|spam|inbox|caixa|emails?|e-mails?|mensagens?|messages?|conversations?|conversas?|files?|arquivos?)\b/i,
    reason: 'Bloqueio permanente: exclusao em massa ou permanente de e-mails, mensagens ou arquivos nao e permitida.'
  },
  {
    pattern: /\b(esvaziar lixeira|empty trash|empty spam|delete forever|excluir permanentemente|delete this repository|apagar este repositorio|close account|encerrar conta|deactivate account|desativar conta|revoke all|revogar tudo)\b/i,
    reason: 'Bloqueio permanente: acao destrutiva irreversivel bloqueada pela politica de seguranca.'
  },
  {
    pattern: /\b(pix|transferir|transferencia|transfer funds|wire transfer|send money|enviar dinheiro|pagar agora|pay now|confirmar pagamento|confirm payment|finalizar compra|place order|complete purchase|sacar|withdraw|redeem|resgatar|send crypto|enviar cripto|swap tokens)\b/i,
    reason: 'Bloqueio permanente: operacoes financeiras, pagamentos, compras ou transferencias nao sao permitidas.'
  },
  {
    pattern: /\b(alterar senha|change password|reset password|disable 2fa|desativar 2fa|turn off two-factor|remove mfa|remover mfa)\b/i,
    reason: 'Bloqueio permanente: alteracao de credenciais ou fatores de autenticacao nao e permitida.'
  }
];

const SENSITIVE_FIELD_PATTERNS =
  /\b(password|passcode|senha|pin|cvv|cvc|csc|security.?code|codigo.?seguranca|card.?number|numero.?cartao|cc-number|cc-csc|seed.?phrase|recovery.?phrase|frase.?secreta|private.?key|chave.?privada)\b/i;

/**
 * Verifica se o hostname pertence a um dominio financeiro ou bancario bloqueado em definitivo.
 */
export function isHardBlockedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return false;

  if (FINANCIAL_HOST_PREFIXES.some((prefix) => host.startsWith(prefix))) {
    return true;
  }

  return HARD_BLOCKED_DOMAINS.some((pattern) => {
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      return host === base || host.endsWith('.' + base);
    }
    return host === pattern || host.endsWith('.' + pattern);
  });
}

/**
 * Garante que URLs navegadas utilizem apenas http: ou https:.
 */
export function validateSafeWebUrl(rawUrl: string): SafetyCheckResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'URL vazia nao permitida.' };
  }

  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return { allowed: false, reason: 'URL invalida.' };
  }

  const proto = parsed.protocol.toLowerCase();
  if (!ALLOWED_WEB_PROTOCOLS.includes(proto as (typeof ALLOWED_WEB_PROTOCOLS)[number])) {
    return {
      allowed: false,
      reason: `Protocolo "${proto}" bloqueado. Apenas HTTP/HTTPS sao permitidos.`
    };
  }

  if (isHardBlockedHost(parsed.hostname)) {
    return {
      allowed: false,
      reason: `Acesso bloqueado em definitivo para o dominio financeiro/sensivel "${parsed.hostname}".`
    };
  }

  return { allowed: true };
}

/**
 * Classifica o contexto de um elemento alvo antes de clicar, submeter ou preencher.
 */
export function evaluateElementActionSafety(
  actionKind: 'click' | 'form_input' | 'type',
  ctx: ElementActionContext
): SafetyCheckResult {
  if (actionKind === 'form_input') {
    if ((ctx.type || '').toLowerCase() === 'password') {
      return {
        allowed: false,
        reason: 'Bloqueio permanente: preenchimento automatico em campos de senha nao e permitido.'
      };
    }

    const fieldFingerprint = [ctx.type, ctx.name, ctx.id, ctx.autocomplete, ctx.ariaLabel, ctx.title]
      .filter(Boolean)
      .join(' ');
    if (SENSITIVE_FIELD_PATTERNS.test(fieldFingerprint)) {
      return {
        allowed: false,
        reason: 'Bloqueio permanente: campo sensivel (senha, cartao, CVV, PIN ou chave privada) protegido.'
      };
    }
  }

  const actionText = [ctx.text, ctx.ariaLabel, ctx.title, ctx.name, ctx.id]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  const fullContext = [actionText, ctx.containerText]
    .filter(Boolean)
    .join(' | ')
    .replace(/\s+/g, ' ')
    .trim();

  // Verifica primeiro o rotulo direto do elemento clicado e, quando aplicavel, o contexto de modal/dialogo.
  for (const rule of DESTRUCTIVE_ACTION_PATTERNS) {
    if (rule.pattern.test(actionText)) {
      return { allowed: false, reason: rule.reason };
    }
    if (actionKind === 'click' && ctx.containerText && rule.pattern.test(fullContext)) {
      // Bloqueia cliques de confirmacao dentro de dialogos destrutivos ("Confirmar", "Delete", "Sim", "OK").
      if (/\b(confirm|confirmar|delete|excluir|apagar|remover|yes|sim|ok|continue|continuar|proceed|prosseguir|send|enviar|pay|pagar)\b/i.test(actionText)) {
        return { allowed: false, reason: rule.reason };
      }
    }
  }

  return { allowed: true };
}
