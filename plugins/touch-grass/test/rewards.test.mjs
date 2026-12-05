import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadState, updateConfig } from '../src/config.mjs';
import { rewardsAction } from '../src/rewards.mjs';

async function localWallet(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'touch-grass-wallet-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { TOUCH_GRASS_HOME: dir };
}

test('repeating a claim or purchase never applies it twice', async (t) => {
  const env = await localWallet(t);
  const originalState = await loadState(env);
  const claim = { receiptId: randomUUID() };
  await Promise.all([rewardsAction('claim', claim, env), rewardsAction('claim', claim, env)]);
  const purchase = { receiptId: randomUUID(), itemId: 'biscuit' };
  await Promise.all([rewardsAction('purchase', purchase, env), rewardsAction('purchase', purchase, env)]);
  const shop = await rewardsAction('shop', {}, env);
  assert.equal(shop.earned, 1);
  assert.equal(shop.balance, 0);
  assert.equal(shop.inventory.biscuit, 1);
  assert.deepEqual(await loadState(env), originalState);
});

test('owned items can be used on a custom companion and insufficient funds cannot be spent', async (t) => {
  const env = await localWallet(t);
  await updateConfig((config) => {
    config.companions.push({ id: 'mochi', name: 'Mochi', assets: {} });
    config.companion = 'mochi';
    return config;
  }, env);
  const shop = await rewardsAction('shop', {}, env);
  assert.deepEqual(shop.catalog.map(({ coins }) => coins), [1, 2, 3]);
  assert.equal(shop.companions.find(({ id }) => id === 'mochi').selected, true);
  const item = { itemId: 'biscuit', receiptId: randomUUID() };
  await assert.rejects(rewardsAction('purchase', item, env), /more coins/);
  await rewardsAction('claim', { receiptId: randomUUID() }, env);
  await rewardsAction('purchase', item, env);
  const use = { itemId: 'biscuit', receiptId: randomUUID(), companionId: 'mochi' };
  assert.equal((await rewardsAction('use', use, env)).inventory.biscuit, 0);
  assert.equal((await rewardsAction('use', use, env)).inventory.biscuit, 0);
  await assert.rejects(rewardsAction('use', { ...use, receiptId: randomUUID() }, env), /before using/);
});
