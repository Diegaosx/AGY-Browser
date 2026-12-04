import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SECURITY_POLICY,
  evaluateToolPermission,
  matchDomainPattern,
  parseUrlTarget
} from './policy.js';
import { DEFAULT_BRIDGE_CONFIG } from './protocol.js';
import { AGY_TOOLS } from './tools.js';

test('parseUrlTarget extracts lowercase protocol and hostname', () => {
  assert.deepEqual(parseUrlTarget('https://Sub.Example.COM/path?a=1'), {
    protocol: 'https:',
    hostname: 'sub.example.com'
  });
});

test('matchDomainPattern handles exact and wildcard rules', () => {
  assert.equal(matchDomainPattern('app.banco.com.br', '*.banco.com.br'), true);
  assert.equal(matchDomainPattern('banco.com.br', '*.banco.com.br'), true);
  assert.equal(matchDomainPattern('outro.com.br', '*.banco.com.br'), false);
});

test('evaluateToolPermission blocks internal chrome:// pages', () => {
  const res = evaluateToolPermission('read_page', 'chrome://extensions', DEFAULT_SECURITY_POLICY);
  assert.equal(res.decision, 'block');
});

test('evaluateToolPermission asks on non-allowlisted site in assisted mode for interactions', () => {
  const res = evaluateToolPermission('computer', 'https://github.com/Diegaosx', DEFAULT_SECURITY_POLICY);
  assert.equal(res.decision, 'ask');
});

test('evaluateToolPermission allows read operations in assisted and readonly modes', () => {
  const res = evaluateToolPermission('read_page', 'https://github.com/Diegaosx', {
    mode: 'readonly',
    rules: []
  });
  assert.equal(res.decision, 'allow');
});

test('evaluateToolPermission blocks interactions in readonly mode even on localhost', () => {
  const res = evaluateToolPermission('form_input', 'http://localhost:3000', {
    mode: 'readonly',
    rules: [{ pattern: 'localhost', action: 'allow' }]
  });
  assert.equal(res.decision, 'block');
});

test('evaluateToolPermission prioritizes block rule over autonomous mode', () => {
  const res = evaluateToolPermission('navigate', 'https://meu.banco.com.br/login', {
    mode: 'autonomous',
    rules: [{ pattern: '*.banco.com.br', action: 'block' }]
  });
  assert.equal(res.decision, 'block');
});

test('DEFAULT_BRIDGE_CONFIG keeps local bridge disabled by default to avoid localhost WS spam', () => {
  assert.equal(DEFAULT_BRIDGE_CONFIG.enabled, false);
  assert.equal(DEFAULT_BRIDGE_CONFIG.pairingToken, '');
});

test('screenshot tool schema supports png and jpeg format options', () => {
  const shot = AGY_TOOLS.find((t) => t.name === 'screenshot');
  assert.ok(shot);
  assert.deepEqual((shot.inputSchema.properties.format as { enum?: string[] }).enum, ['png', 'jpeg']);
  assert.ok(shot.inputSchema.properties.quality);
});
