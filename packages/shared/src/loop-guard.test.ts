import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVisitedPagesMemoryBlock,
  evaluateLoopProgress,
  isContinuationPrompt,
  isMutatingToolAction,
  stripInjectedContextHeaders,
  summarizeCompactToolResult,
  type AgentStepRecord
} from './loop-guard.js';

test('stripInjectedContextHeaders removes extension context headers and preserves user prompt', () => {
  const prompt =
    '[Grupo HubAgy ativo: agentGroupId=10, workingTabId=55]\n' +
    '[Contexto da aba ativa atual: tabId=55, titulo="Cloudflare", url="https://dash.cloudflare.com"]\n\n' +
    'Continuar tarefa';

  assert.equal(stripInjectedContextHeaders(prompt), 'Continuar tarefa');
  assert.equal(isContinuationPrompt(prompt), true);
  assert.equal(isContinuationPrompt('continuar'), true);
  assert.equal(isContinuationPrompt('Pode continuar.'), true);
  assert.equal(isContinuationPrompt('Desative o Bot Fight Mode na Cloudflare'), false);
  assert.equal(isContinuationPrompt('Descrever em que ponto parou'), false);
});

test('isMutatingToolAction distinguishes state-changing actions from passive reads and scrolls', () => {
  assert.equal(isMutatingToolAction('form_input', { refId: 'e1', value: 'x' }), true);
  assert.equal(isMutatingToolAction('computer', { action: 'click', refId: 'e2' }), true);
  assert.equal(isMutatingToolAction('computer', { action: 'scroll', deltaY: 500 }), false);
  assert.equal(isMutatingToolAction('computer', { action: 'hover', refId: 'e2' }), false);
  assert.equal(isMutatingToolAction('read_page', {}), false);
  assert.equal(isMutatingToolAction('screenshot', {}), false);
});

test('summarizeCompactToolResult keeps url, title, counts and controls instead of blank omission', () => {
  const raw =
    '<tool_result tool="read_page" status="ok">\n<untrusted_page_data>\n' +
    JSON.stringify({
      tabId: 123,
      url: 'https://dash.cloudflare.com/zone/security/settings',
      title: 'Seguranca | Cloudflare',
      elementCount: 92,
      truncated: false,
      elements: [
        { refId: 'e1', text: 'Bot Fight Mode' },
        { refId: 'e2', text: 'Block AI Bots' }
      ]
    }) +
    '\n</untrusted_page_data>\n</tool_result>';

  const summary = summarizeCompactToolResult(raw);
  assert.match(summary, /dash\.cloudflare\.com\/zone\/security\/settings/);
  assert.match(summary, /Seguranca \| Cloudflare/);
  assert.match(summary, /elementos=92/);
  assert.match(summary, /Bot Fight Mode/);
});

test('evaluateLoopProgress nudges on repeated read-only exploration and aborts before burning 50 steps', () => {
  const records: AgentStepRecord[] = [
    { step: 1, tool: 'read_page', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false },
    { step: 2, tool: 'get_page_text', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false },
    { step: 3, tool: 'screenshot', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false },
    { step: 4, tool: 'navigate', url: 'https://dash.cloudflare.com/b', ok: true, mutating: false },
    { step: 5, tool: 'read_page', url: 'https://dash.cloudflare.com/b', ok: true, mutating: false },
    { step: 6, tool: 'screenshot', url: 'https://dash.cloudflare.com/b', ok: true, mutating: false }
  ];

  const nudgeEval = evaluateLoopProgress(records, 0);
  assert.equal(nudgeEval.state, 'nudge');
  assert.match(nudgeEval.guidance, /ALERTA ANTI-LOOP/);

  records.push(
    { step: 7, tool: 'navigate', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false },
    { step: 8, tool: 'read_page', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false },
    { step: 9, tool: 'navigate', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false }
  );

  const abortEval = evaluateLoopProgress(records, 1);
  assert.equal(abortEval.state, 'abort');
  assert.match(abortEval.guidance, /LIMITE ANTI-LOOP ATINGIDO/);
});

test('evaluateLoopProgress resets read-only streak after a successful mutating action', () => {
  const records: AgentStepRecord[] = [
    { step: 1, tool: 'read_page', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false },
    { step: 2, tool: 'screenshot', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false },
    { step: 3, tool: 'computer', action: 'click', url: 'https://dash.cloudflare.com/a', ok: true, mutating: true },
    { step: 4, tool: 'read_page', url: 'https://dash.cloudflare.com/a', ok: true, mutating: false }
  ];

  const ev = evaluateLoopProgress(records, 0);
  assert.equal(ev.state, 'ok');
  assert.equal(ev.consecutiveReadOnlySteps, 1);
});

test('buildVisitedPagesMemoryBlock summarizes visited pages and mutation count', () => {
  const block = buildVisitedPagesMemoryBlock([
    { step: 1, tool: 'navigate', url: 'https://dash.cloudflare.com/a', title: 'Bots', ok: true, mutating: false },
    { step: 2, tool: 'read_page', url: 'https://dash.cloudflare.com/a', title: 'Bots', ok: true, mutating: false },
    { step: 3, tool: 'computer', action: 'click', url: 'https://dash.cloudflare.com/a', ok: true, mutating: true }
  ]);

  assert.match(block, /Total de passos executados: 3/);
  assert.match(block, /computer\(click\) \[ok\]/);
  assert.match(block, /https:\/\/dash\.cloudflare\.com\/a/);
});
