import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_AGENT_GROUP_TABS,
  RECYCLE_TAB_AFTER_NAVIGATIONS,
  decideTabAcquisitionStrategy,
  isSingleSessionHost,
  pickWorkerTabForReuse,
  promptLikelyTargetsCurrentPage,
  selectExistingAgentGroupId,
  selectFallbackGroupTabId
} from './tab-pool.js';

test('selectExistingAgentGroupId reuses matching HubAgy group even if preferredGroupId is stale', () => {
  const groups = [
    { id: 10, title: 'Trabalho' },
    { id: 42, title: 'HubAgy' },
    { id: 99, title: 'HubAgy' }
  ];

  assert.equal(selectExistingAgentGroupId(groups, null), 42);
  assert.equal(selectExistingAgentGroupId(groups, 777), 42);
  assert.equal(selectExistingAgentGroupId(groups, 99), 99);
  assert.equal(selectExistingAgentGroupId([{ id: 10, title: 'Outro' }], null), null);
});

test('pickWorkerTabForReuse returns null below capacity unless forceReuse is true', () => {
  const candidates = [
    { id: 1, active: false, lastUsedAt: 100, navCount: 2, agentOwned: true },
    { id: 2, active: true, lastUsedAt: 200, navCount: 1, agentOwned: true }
  ];

  assert.equal(pickWorkerTabForReuse(candidates), null);
  const forced = pickWorkerTabForReuse(candidates, { forceReuse: true });
  assert.equal(forced?.tab.id, 1);
  assert.equal(forced?.shouldRecycle, false);
});

test('pickWorkerTabForReuse enforces pool cap prioritizing idle agent-owned tabs and flags recycling after threshold', () => {
  const candidates = [
    { id: 10, active: false, lastUsedAt: 50, navCount: 1, agentOwned: false },
    { id: 11, active: true, lastUsedAt: 300, navCount: 3, agentOwned: true },
    {
      id: 12,
      active: false,
      lastUsedAt: 100,
      navCount: RECYCLE_TAB_AFTER_NAVIGATIONS,
      agentOwned: true
    },
    { id: 13, active: false, lastUsedAt: 250, navCount: 2, agentOwned: true }
  ];

  assert.equal(candidates.length, MAX_AGENT_GROUP_TABS);
  const picked = pickWorkerTabForReuse(candidates);
  assert.equal(picked?.tab.id, 12);
  assert.equal(picked?.shouldRecycle, true);

  const excluding12 = pickWorkerTabForReuse(candidates, { excludeTabIds: [12] });
  assert.equal(excluding12?.tab.id, 13);
  assert.equal(excluding12?.shouldRecycle, false);
});

test('isSingleSessionHost recognizes single-session apps and rich editors', () => {
  assert.equal(isSingleSessionHost('web.whatsapp.com'), true);
  assert.equal(isSingleSessionHost('meet.google.com'), true);
  assert.equal(isSingleSessionHost('www.figma.com'), true);
  assert.equal(isSingleSessionHost('docs.google.com'), true);
  assert.equal(isSingleSessionHost('sub.canva.com'), true);
  assert.equal(isSingleSessionHost('github.com'), false);
  assert.equal(isSingleSessionHost('news.ycombinator.com'), false);
});

test('decideTabAcquisitionStrategy implements smart hybrid clone vs adopt rules', () => {
  assert.equal(
    decideTabAcquisitionStrategy({ inAgentGroup: true, hostname: 'example.com' }).strategy,
    'already_in_group'
  );

  assert.equal(
    decideTabAcquisitionStrategy({ inAgentGroup: false, hostname: 'example.com' }).strategy,
    'clone'
  );

  assert.equal(
    decideTabAcquisitionStrategy({ inAgentGroup: false, hostname: 'web.whatsapp.com' }).strategy,
    'adopt'
  );

  assert.equal(
    decideTabAcquisitionStrategy({
      inAgentGroup: false,
      hostname: 'example.com',
      probe: { hasDirtyForm: true }
    }).strategy,
    'adopt'
  );

  assert.equal(
    decideTabAcquisitionStrategy({
      inAgentGroup: false,
      hostname: 'example.com',
      probe: { hasOpenModal: true }
    }).strategy,
    'adopt'
  );

  assert.equal(
    decideTabAcquisitionStrategy({
      inAgentGroup: false,
      hostname: 'youtube.com',
      audible: true
    }).strategy,
    'adopt'
  );

  assert.equal(
    decideTabAcquisitionStrategy({
      inAgentGroup: false,
      hostname: 'web.whatsapp.com',
      forceStrategy: 'clone'
    }).strategy,
    'clone'
  );

  assert.equal(
    decideTabAcquisitionStrategy({
      inAgentGroup: false,
      hostname: 'example.com',
      forceStrategy: 'adopt'
    }).strategy,
    'adopt'
  );
});

test('promptLikelyTargetsCurrentPage distinguishes current-page requests from external navigation', () => {
  assert.equal(promptLikelyTargetsCurrentPage('resuma esta pagina', 'https://example.com'), true);
  assert.equal(promptLikelyTargetsCurrentPage('preencha o formulario aqui', 'https://example.com'), true);
  assert.equal(
    promptLikelyTargetsCurrentPage('pesquise no google precos de notebook', 'https://example.com'),
    false
  );
  assert.equal(
    promptLikelyTargetsCurrentPage('abra o site https://openai.com e veja os planos', 'https://example.com'),
    false
  );
  assert.equal(
    promptLikelyTargetsCurrentPage('analise https://example.com/pricing', 'https://example.com/home'),
    true
  );
});

test('selectFallbackGroupTabId prefers workingTabId and otherwise most recently used group tab', () => {
  const candidates = [
    { id: 21, active: false, lastUsedAt: 100, navCount: 1, agentOwned: true },
    { id: 22, active: false, lastUsedAt: 350, navCount: 2, agentOwned: true },
    { id: 23, active: true, lastUsedAt: 200, navCount: 1, agentOwned: false }
  ];

  assert.equal(selectFallbackGroupTabId(candidates, 21), 21);
  assert.equal(selectFallbackGroupTabId(candidates, 999), 22);
  assert.equal(selectFallbackGroupTabId([], 21), null);
});
