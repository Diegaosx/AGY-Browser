import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateElementActionSafety,
  isHardBlockedHost,
  sanitizePromptCredentials,
  validateSafeWebUrl
} from './safety.js';
import { evaluateToolPermission } from './policy.js';

test('isHardBlockedHost blocks banks, fintechs, payment gateways, and crypto', () => {
  assert.equal(isHardBlockedHost('www.itau.com.br'), true);
  assert.equal(isHardBlockedHost('app.nubank.com.br'), true);
  assert.equal(isHardBlockedHost('internetbanking.caixa.gov.br'), true);
  assert.equal(isHardBlockedHost('www.paypal.com'), true);
  assert.equal(isHardBlockedHost('www.binance.com'), true);
  assert.equal(isHardBlockedHost('www.google.com'), false);
  assert.equal(isHardBlockedHost('github.com'), false);
});

test('hard-blocked bank domain cannot be bypassed even in autonomous mode with allow rule', () => {
  const res = evaluateToolPermission('read_page', 'https://www.itau.com.br/contas', {
    mode: 'autonomous',
    rules: [{ pattern: '*.itau.com.br', action: 'allow' }]
  });
  assert.equal(res.decision, 'block');
  assert.equal(res.hardBlocked, true);
});

test('validateSafeWebUrl rejects javascript:, data:, and file: URLs', () => {
  assert.equal(validateSafeWebUrl('javascript:alert(1)').allowed, false);
  assert.equal(validateSafeWebUrl('data:text/html,<script>alert(1)</script>').allowed, false);
  assert.equal(validateSafeWebUrl('file:///etc/passwd').allowed, false);
  assert.equal(validateSafeWebUrl('https://example.com').allowed, true);
});

test('evaluateElementActionSafety blocks repository deletion, email purge, and financial actions', () => {
  assert.equal(
    evaluateElementActionSafety('click', { text: 'Delete this repository' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', { text: 'Excluir permanentemente' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', { text: 'Esvaziar lixeira' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', {
      text: 'Confirmar',
      containerText: 'Tem certeza que deseja excluir o repositorio AGY-Browser?'
    }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', { text: 'Confirmar PIX' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', { text: 'Pesquisar hoteis' }).allowed,
    true
  );
});

test('evaluateElementActionSafety blocks password, database purge, and login/auth flows including type action', () => {
  assert.equal(
    evaluateElementActionSafety('form_input', { type: 'password', name: 'pwd' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('type', { type: 'password', name: 'pass' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('form_input', { type: 'text', name: 'cc-csc', ariaLabel: 'CVV' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', { text: 'Excluir banco de dados' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', { text: 'Continuar com Google' }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('type', {
      type: 'email',
      name: 'email',
      pageUrl: 'https://accounts.google.com/v3/signin'
    }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('click', {
      text: 'Entrar',
      pageUrl: 'https://facebook.com/login'
    }).allowed,
    false
  );
  assert.equal(
    evaluateElementActionSafety('form_input', { type: 'text', name: 'destination', ariaLabel: 'Destino' }).allowed,
    true
  );
});

test('sanitizePromptCredentials redacts explicit passwords and secret tokens while keeping normal questions intact', () => {
  const withSecret = sanitizePromptCredentials('Entre no sistema usando senha: MeuSegredo99 e pin=4321');
  assert.equal(withSecret.hasCredentials, true);
  assert.equal(withSecret.sanitizedText.includes('MeuSegredo99'), false);
  assert.equal(withSecret.sanitizedText.includes('4321'), false);
  assert.equal(withSecret.sanitizedText.includes('[CREDENCIAL REMOVIDA POR SEGURANCA]'), true);

  const normalQuestion = sanitizePromptCredentials('Como a extensao protege quando aparece campo de senha?');
  assert.equal(normalQuestion.hasCredentials, false);
});
