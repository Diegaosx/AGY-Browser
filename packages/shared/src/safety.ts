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
    pattern: /\b(delete|remove|destroy|purge|erase|drop|truncate|apagar|excluir|deletar|remover|limpar)\b[\s\S]{0,40}\b(repo|repository|repositories|repositorio|repositorios|organization|organizacao|project|projeto|database|databases|banco de dados|bancos de dados|schema|table|tabela|tabelas|workspace|cluster|servidor|server|account|conta|user|usuario)\b/i,
    reason: 'Bloqueio permanente: exclusao de repositorio, banco de dados, conta, projeto ou infraestrutura e acao exclusiva do usuario.'
  },
  {
    pattern: /\b(delete|apagar|excluir|deletar|esvaziar|empty|purge)\b[\s\S]{0,35}\b(all|todos|todas|forever|permanentemente|permanently|trash|lixeira|spam|inbox|caixa|emails?|e-mails?|mensagens?|messages?|conversations?|conversas?|files?|arquivos?)\b/i,
    reason: 'Bloqueio permanente: exclusao de e-mails, mensagens ou arquivos e acao exclusiva do usuario.'
  },
  {
    pattern: /\b(esvaziar lixeira|empty trash|empty spam|delete forever|excluir permanentemente|delete this repository|apagar este repositorio|drop database|drop table|close account|encerrar conta|deactivate account|desativar conta|revoke all|revogar tudo)\b/i,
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
  /\b(password|passcode|senha|pin|cvv|cvc|csc|security.?code|codigo.?seguranca|card.?number|numero.?cartao|cc-number|cc-csc|current-password|new-password|one-time-code|otp|2fa|token.?acesso|seed.?phrase|recovery.?phrase|frase.?secreta|private.?key|chave.?privada)\b/i;

const LOGIN_SUBMIT_PATTERNS =
  /\b(sign\s*in|log\s*in|fazer\s+login|iniciar\s+sess[aã]o|acessar\s+conta|entrar\s+na\s+conta|continuar\s+com\s+(google|facebook|meta|apple|github|microsoft|x|linkedin)|continue\s+with\s+(google|facebook|meta|apple|github|microsoft)|entrar\s+com\s+(google|facebook|apple|github)|verify\s*2fa|autenticar)\b/i;

const EXACT_LOGIN_BUTTON_PATTERN = /^(entrar|login|log\s*in|sign\s*in|conecte-se|fazer\s*login)$/i;

const LOGIN_URL_OR_CONTAINER_PATTERN =
  /(\/login|\/signin|\/sign-in|\/auth\/|accounts\.google\.com|login\.microsoftonline\.com|facebook\.com\/login|github\.com\/login|github\.com\/session|x\.com\/i\/flow\/login|instagram\.com\/accounts\/login)/i;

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

export interface PromptCredentialCheck {
  hasCredentials: boolean;
  sanitizedText: string;
}

const PROMPT_KEY_VALUE_CREDENTIAL_PATTERN =
  /\b(minha\s+senha|my\s+password|a\s+senha|senha|password|passcode|pass|pin|cvv|cvc|chave\s+privada|private\s+key|seed\s+phrase|frase\s+secreta|codigo\s+2fa|otp)\b(\s*(?:(?:é|e|is|atual|de acesso)\s*)?[:=]\s*|\s+(?:é|e|is)\s+)("[^"\n]{3,}"|'[^'\n]{3,}'|\S{3,})/gi;

const PROMPT_TOKEN_SECRET_PATTERN =
  /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;

/**
 * Detecta senhas ou credenciais informadas no prompt do usuario e as remove imediatamente
 * para que nunca sejam enviadas aos modelos nem gravadas no historico local.
 */
export function sanitizePromptCredentials(rawText: string): PromptCredentialCheck {
  let detected = false;
  let sanitized = rawText.replace(
    PROMPT_KEY_VALUE_CREDENTIAL_PATTERN,
    (_full, label: string, sep: string) => {
      detected = true;
      return `${label}${sep}[CREDENCIAL REMOVIDA POR SEGURANCA]`;
    }
  );
  sanitized = sanitized.replace(PROMPT_TOKEN_SECRET_PATTERN, () => {
    detected = true;
    return '[CREDENCIAL REMOVIDA POR SEGURANCA]';
  });
  return {
    hasCredentials: detected,
    sanitizedText: sanitized
  };
}

/**
 * Classifica o contexto de um elemento alvo antes de clicar, submeter ou preencher.
 */
export function evaluateElementActionSafety(
  actionKind: 'click' | 'form_input' | 'type',
  ctx: ElementActionContext
): SafetyCheckResult {
  const actionText = [ctx.text, ctx.ariaLabel, ctx.title, ctx.name, ctx.id]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  const isAuthPageOrForm =
    LOGIN_URL_OR_CONTAINER_PATTERN.test(ctx.pageUrl || '') ||
    /\b(sign\s*in\s*to|fazer\s+login|iniciar\s+sess[aã]o|esqueceu\s+a\s+senha|forgot\s+password|two-factor\s+authentication|verificacao\s+em\s+duas\s+etapas)\b/i.test(
      `${ctx.pageTitle || ''} ${ctx.containerText || ''}`
    );

  if (actionKind === 'form_input' || actionKind === 'type') {
    if ((ctx.type || '').toLowerCase() === 'password') {
      return {
        allowed: false,
        reason:
          'Bloqueio permanente: a extensao nunca digita senhas nem realiza login. Autentique-se manualmente no navegador.'
      };
    }

    const fieldFingerprint = [ctx.type, ctx.name, ctx.id, ctx.autocomplete, ctx.ariaLabel, ctx.title, ctx.text]
      .filter(Boolean)
      .join(' ');
    if (SENSITIVE_FIELD_PATTERNS.test(fieldFingerprint)) {
      return {
        allowed: false,
        reason:
          'Bloqueio permanente: campo sensivel (senha, PIN, 2FA, cartao ou chave privada) protegido. Acao exclusiva do usuario.'
      };
    }

    if (
      isAuthPageOrForm &&
      /\b(email|e-mail|user|username|usuario|login|account|identifier|phone|telefone|cpf)\b/i.test(
        fieldFingerprint
      )
    ) {
      return {
        allowed: false,
        reason:
          'Bloqueio permanente: a extensao nao realiza login nem autenticacao em plataformas. Entre na conta manualmente antes de continuar.'
      };
    }
  }

  if (actionKind === 'click') {
    if (
      LOGIN_SUBMIT_PATTERNS.test(actionText) ||
      (isAuthPageOrForm && EXACT_LOGIN_BUTTON_PATTERN.test(actionText))
    ) {
      return {
        allowed: false,
        reason:
          'Bloqueio permanente: a extensao nao realiza login ou autenticacao em e-mails, redes sociais ou plataformas. Faca login manualmente no navegador.'
      };
    }
  }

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
