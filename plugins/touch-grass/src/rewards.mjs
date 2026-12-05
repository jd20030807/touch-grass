import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT, atomicWrite, loadConfig, loadState, pathExists, readJsonOrDefault, withDataLock } from './config.mjs';
import { availableCompanions } from './engine.mjs';

const catalog = [
  { id: 'biscuit', name: 'Fish biscuit', coins: 1, animation: 'snack', verb: 'Feed' },
  { id: 'saucer', name: 'Water saucer', coins: 2, animation: 'water', verb: 'Serve' },
  { id: 'yarn', name: 'Yarn ball', coins: 3, animation: 'walk', verb: 'Play' }
];
const emptyWallet = { balance: 0, earned: 0, inventory: {}, receipts: [] };

async function assetUrl(file) {
  return file && await pathExists(file) ? pathToFileURL(file).href : null;
}

async function shopCompanions(env) {
  const config = await loadConfig(env);
  const companions = await availableCompanions(config);
  return Promise.all(companions.map(async (companion) => {
    const portrait = companion.bundled
      ? path.join(PLUGIN_ROOT, 'assets', 'welcome', `${companion.id}.png`)
      : null;
    const portraitUrl = await assetUrl(portrait);
    const animations = await Promise.all(catalog.map(async ({ id, animation }) => [
      id, await assetUrl(companion.assets[animation])
    ]));
    return {
      id: companion.id,
      name: companion.name,
      selected: config.companion === companion.id,
      portraitUrl,
      idleUrl: portraitUrl ?? await assetUrl(companion.assets.eyes),
      animations: Object.fromEntries(animations)
    };
  }));
}

export async function rewardsAction(action, args = {}, env = process.env) {
  if (!['shop', 'claim', 'purchase', 'use'].includes(action)) throw new Error('Unknown rewards action.');
  if (action !== 'shop' && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(args.receiptId ?? '')) {
    throw new Error('Invalid rewards receipt.');
  }
  const item = catalog.find(({ id }) => id === args.itemId);
  if (action === 'purchase' || action === 'use') {
    if (!item) throw new Error('That item is no longer available.');
  }
  if (action === 'use') {
    const companions = await shopCompanions(env);
    if (!companions.some(({ id }) => id === args.companionId)) {
      throw new Error('That companion is no longer available.');
    }
  }
  const totals = await withDataLock(async ({ rewards }) => {
    const wallet = await readJsonOrDefault(rewards, emptyWallet);
    const receipt = wallet.receipts.find(({ id }) => id === args.receiptId);
    if (receipt && (receipt.action !== action || receipt.itemId !== item?.id)) {
      throw new Error('That action has already been used.');
    }
    const repeatedClaim = action === 'claim' && wallet.lastClaimReceipt === args.receiptId;
    if (action !== 'shop' && !receipt && !repeatedClaim) {
      if (action === 'claim') {
        const { pendingReward } = await loadState(env);
        if (pendingReward?.receiptId !== args.receiptId || Date.now() >= pendingReward.expiresAt) {
          throw new Error('That reminder can no longer earn a coin. Tap Yes on your next scheduled reminder.');
        }
        wallet.balance += 1;
        wallet.earned += 1;
        wallet.lastClaimReceipt = args.receiptId;
      } else if (action === 'purchase') {
        if (wallet.balance < item.coins) throw new Error('You need more coins for that.');
        wallet.balance -= item.coins;
        wallet.inventory[item.id] = (wallet.inventory[item.id] ?? 0) + 1;
      } else {
        if (!wallet.inventory[item.id]) throw new Error('Buy this item before using it.');
        wallet.inventory[item.id] -= 1;
      }
      // Keep a small, opaque retry buffer. It holds no reminder or companion IDs.
      wallet.receipts = [
        ...wallet.receipts.slice(-31),
        { id: args.receiptId, action, ...(item ? { itemId: item.id } : {}) }
      ];
      await atomicWrite(rewards, wallet);
    }
    return { balance: wallet.balance, earned: wallet.earned, inventory: wallet.inventory };
  }, env);

  if (action !== 'shop') return totals;
  return {
    ...totals,
    catalog: catalog.map(({ animation, ...item }) => item),
    companions: await shopCompanions(env)
  };
}
