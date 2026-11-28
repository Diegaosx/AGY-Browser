import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_AGENT_GROUP_TABS,
  RECYCLE_TAB_AFTER_NAVIGATIONS,
  pickWorkerTabForReuse,
  selectExistingAgentGroupId
} from './tab-pool.js';

test('selectExistingAgentGroupId reuses matching AGY Browser group even if preferredGroupId is stale', () => {
  const groups = [
    { id: 10, title: 'Trabalho' },
    { id: 42, title: 'AGY Browser' },
    { id: 99, title: 'AGY Browser' }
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
    }
  ];

  assert.equal(candidates.length, MAX_AGENT_GROUP_TABS);
  const picked = pickWorkerTabForReuse(candidates);
  assert.equal(picked?.tab.id, 12);
  assert.equal(picked?.shouldRecycle, true);
});
