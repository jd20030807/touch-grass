import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishAgentSession } from '../src/bridge.mjs';
import { defaultConfig, loadState, saveConfig } from '../src/config.mjs';
import { inferHost, previewReminder, recordActivity, tickActivity } from '../src/engine.mjs';

async function tempEnv() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'touch-grass-engine-'));
  return {
    directory,
    env: {
      TOUCH_GRASS_HOME: path.join(directory, 'data'),
      TOUCH_GRASS_BRIDGE_DIR: path.join(directory, 'bridge'),
      CODEX_THREAD_ID: 'local-test-thread'
    }
  };
}

function localTime(hours, minutes = 0) {
  return new Date(2026, 7, 26, hours, minutes, 0, 0).getTime();
}

async function writePresence(env, nowMs, options = {}) {
  await mkdir(env.TOUCH_GRASS_BRIDGE_DIR, { recursive: true, mode: 0o700 });
  const snapshot = {
    schemaVersion: 1,
    helperInstanceId: options.helperInstanceId ?? 'helper-a',
    stretchId: options.stretchId ?? 'stretch-a',
    stretchEngagedMs: options.stretchEngagedMs ?? 0,
    sampledAt: new Date(options.sampledAtMs ?? nowMs).toISOString(),
    engaged: options.engaged ?? true
  };
  await writeFile(
    path.join(env.TOUCH_GRASS_BRIDGE_DIR, 'presence.json'),
    `${JSON.stringify(snapshot)}\n`,
    { mode: 0o600 }
  );
}

const hook = { hook_event_name: 'UserPromptSubmit', session_id: 'private-session-id' };

test('host inference does not mistake Claude hook model metadata for Codex', () => {
  assert.equal(inferHost({ model: 'shared-model-field' }, { CLAUDECODE: '1' }), 'claude-code');
  assert.equal(inferHost({ model: 'shared-model-field' }, { CODEX_THREAD_ID: 'thread' }), 'codex');
  assert.equal(inferHost({ model: 'shared-model-field' }, {}), 'agent');
});

test('per-invocation host markers beat markers inherited from a parent shell', () => {
  assert.equal(
    inferHost({}, { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CODEX_THREAD_ID: 'thread' }),
    'codex'
  );
  assert.equal(
    inferHost({}, { CODEX_THREAD_ID: 'thread', CLAUDE_PLUGIN_ROOT: '/plugins/touch-grass' }),
    'claude-code'
  );
});

test('hook frequency alone never advances reminder clocks', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'snack', 'walk', 'bedtime', 'lunch', 'dinner'];
    config.reminderSchedules.eyes.intervalMinutes = 1;
    await saveConfig(config, env);
    const base = localTime(12);

    await recordActivity(hook, { env, nowMs: base });
    const result = await recordActivity({ ...hook, hook_event_name: 'PostToolUse' }, { env, nowMs: base + 10 * 60_000 });
    assert.equal(result.due, false);
    assert.equal(result.reason, 'presence-unavailable');
    assert.equal(result.state.activeMsByReminder.eyes ?? 0, 0);
    assert.equal('lastHookAt' in result.state, false);
    assert.equal('lastEventName' in result.state, false);
    assert.equal('lastHost' in result.state, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the native scheduler advances and delivers reminders without an agent lease', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'snack', 'walk', 'bedtime', 'lunch', 'dinner'];
    config.reminderSchedules.eyes.intervalMinutes = 1;
    await saveConfig(config, env);
    const base = localTime(12);

    await writePresence(env, base, { stretchEngagedMs: 0 });
    await tickActivity({ env, nowMs: base });
    await assert.rejects(
      readdir(path.join(env.TOUCH_GRASS_BRIDGE_DIR, 'sessions')),
      { code: 'ENOENT' },
      'desktop timing must not manufacture or require an agent lease'
    );

    await writePresence(env, base + 60_000, { stretchEngagedMs: 60_000 });
    const delivered = [];
    const result = await tickActivity({
      env,
      nowMs: base + 60_000,
      deliver: (payload, { rewardReceipt }) => { delivered.push({ id: payload.id, rewardReceipt }); }
    });
    assert.equal(result.due, true);
    const { pendingReward } = await loadState(env);
    assert.match(pendingReward.receiptId, /^[a-f\d-]{36}$/);
    assert.equal(pendingReward.expiresAt, base + 60_000 + (config.reminderDurationSeconds + 10) * 1000);
    assert.deepEqual(delivered, [{ id: 'eyes', rewardReceipt: pendingReward.receiptId }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('clock reminders are evaluated by the native scheduler without hooks', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'walk', 'eyes', 'bedtime', 'lunch', 'dinner'];
    await saveConfig(config, env);
    const nowMs = localTime(10, 30);
    await writePresence(env, nowMs, { engaged: true });

    const result = await tickActivity({ env, nowMs, deliver: () => {} });
    assert.equal(result.due, true);
    assert.equal(result.payload.id, 'snack');
    await assert.rejects(readdir(path.join(env.TOUCH_GRASS_BRIDGE_DIR, 'sessions')), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('each active reminder consumes its own aggregate presence clock', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['stretch', 'snack', 'walk', 'bedtime', 'lunch', 'dinner'];
    await saveConfig(config, env);
    const base = localTime(12);

    await writePresence(env, base, { stretchEngagedMs: 0 });
    await recordActivity(hook, { env, nowMs: base });

    await writePresence(env, base + 20 * 60_000, { stretchEngagedMs: 20 * 60_000 });
    const eyeBreak = await recordActivity(hook, { env, nowMs: base + 20 * 60_000 });
    assert.equal(eyeBreak.due, true);
    assert.equal(eyeBreak.payload.id, 'eyes');
    assert.equal(eyeBreak.state.activeMsByReminder.eyes, 0);
    assert.equal(eyeBreak.state.activeMsByReminder.water, 20 * 60_000);

    await writePresence(env, base + 30 * 60_000, { stretchEngagedMs: 30 * 60_000 });
    const waterBreak = await recordActivity(hook, { env, nowMs: base + 30 * 60_000 });
    assert.equal(waterBreak.due, true);
    assert.equal(waterBreak.payload.id, 'water');
    assert.equal(waterBreak.state.activeMsByReminder.water, 0);
    assert.equal(waterBreak.state.activeMsByReminder.eyes, 10 * 60_000);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reminders coming due together are spaced out instead of arriving at once', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['walk', 'snack', 'bedtime', 'lunch', 'dinner'];
    await saveConfig(config, env);
    const base = localTime(12);

    await writePresence(env, base, { stretchEngagedMs: 0 });
    await recordActivity(hook, { env, nowMs: base });

    // One hour in, eye rest, water, and stretch are all exactly at their interval.
    await writePresence(env, base + 60 * 60_000, { stretchEngagedMs: 60 * 60_000 });
    const first = await recordActivity(hook, { env, nowMs: base + 60 * 60_000 });
    assert.equal(first.due, true);
    assert.equal(first.payload.id, 'eyes');

    // A hook seconds later must not fire the next one on top of it.
    await writePresence(env, base + 60 * 60_000 + 5_000, { stretchEngagedMs: 60 * 60_000 + 5_000 });
    const immediate = await recordActivity(hook, { env, nowMs: base + 60 * 60_000 + 5_000 });
    assert.equal(immediate.due, false);
    assert.equal(immediate.reason, 'recently-reminded');

    // Once the gap has passed it is still waiting, not lost.
    await writePresence(env, base + 66 * 60_000, { stretchEngagedMs: 66 * 60_000 });
    const second = await recordActivity(hook, { env, nowMs: base + 66 * 60_000 });
    assert.equal(second.due, true);
    assert.equal(second.payload.id, 'water');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a reminder is kept, not consumed, when the popup companion is not running', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'snack', 'walk', 'bedtime', 'lunch', 'dinner'];
    await saveConfig(config, env);
    const base = localTime(12);

    await writePresence(env, base, { stretchEngagedMs: 0 });
    await recordActivity(hook, { env, nowMs: base });

    await writePresence(env, base + 20 * 60_000, { stretchEngagedMs: 20 * 60_000 });
    const failed = await recordActivity(hook, {
      env,
      nowMs: base + 20 * 60_000,
      deliver: () => { throw new Error('The Touch Grass popup helper is not running.'); }
    });
    assert.equal(failed.due, false);
    assert.equal(failed.reason, 'popup-unavailable');
    assert.equal(failed.state.reminderCount, 0);
    assert.equal(failed.state.lastReminderId, null);
    assert.equal(failed.state.activeMsByReminder.eyes, 20 * 60_000, 'the clock must not be reset by a failed delivery');

    // Once the companion is back the same reminder still arrives.
    const delivered = [];
    await writePresence(env, base + 21 * 60_000, { stretchEngagedMs: 21 * 60_000 });
    const ok = await recordActivity(hook, {
      env,
      nowMs: base + 21 * 60_000,
      deliver: (payload) => { delivered.push(payload.id); }
    });
    assert.equal(ok.due, true);
    assert.equal(ok.payload.id, 'eyes');
    assert.deepEqual(delivered, ['eyes']);
    assert.equal(ok.state.activeMsByReminder.eyes, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('fallback art never shows a companion the user hid', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.customReminders = [{
      id: 'breathe',
      title: 'Breathe',
      message: 'Take five slow breaths.',
      enabled: true,
      schedule: { kind: 'active', intervalMinutes: 45 }
    }];
    await saveConfig(config, env);
    const both = await previewReminder('breathe', { env });
    assert.deepEqual(
      both.assetPaths.map((item) => path.basename(item)),
      ['nian.png', 'yuzu.png']
    );

    const hiddenConfig = { ...config, hiddenCompanionIds: ['nian'] };
    await saveConfig(hiddenConfig, env);
    const one = await previewReminder('breathe', { env });
    assert.equal(one.assetPaths, undefined, 'one remaining cat cannot use the pair layout');
    assert.equal(path.basename(one.assetPath), 'yuzu.png');
    assert.equal(one.artPending, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a new presence stretch restarts every activity-based clock', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'snack', 'walk', 'bedtime', 'lunch', 'dinner'];
    await saveConfig(config, env);
    const base = localTime(12);

    await writePresence(env, base, { stretchEngagedMs: 0 });
    await recordActivity(hook, { env, nowMs: base });
    await writePresence(env, base + 15 * 60_000, { stretchEngagedMs: 15 * 60_000 });
    const beforeAway = await recordActivity(hook, { env, nowMs: base + 15 * 60_000 });
    assert.equal(beforeAway.state.activeMsByReminder.eyes, 15 * 60_000);

    await writePresence(env, base + 30 * 60_000, { stretchId: 'stretch-b', stretchEngagedMs: 5 * 60_000 });
    const afterAway = await recordActivity(hook, { env, nowMs: base + 30 * 60_000 });
    assert.equal(afterAway.due, false);
    assert.equal(afterAway.state.activeMsByReminder.eyes, 5 * 60_000);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('stale presence is ignored instead of falling back to hook gaps', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'snack', 'walk', 'bedtime', 'lunch', 'dinner'];
    await saveConfig(config, env);
    const nowMs = localTime(12);
    await writePresence(env, nowMs, {
      stretchEngagedMs: 25 * 60_000,
      sampledAtMs: nowMs - 21_000
    });
    const result = await recordActivity(hook, { env, nowMs });
    assert.equal(result.due, false);
    assert.equal(result.reason, 'presence-unavailable');
    assert.equal(result.state.activeMsByReminder.eyes ?? 0, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('clock reminders wait until the user is present in the coding app', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'walk', 'eyes', 'bedtime', 'lunch', 'dinner'];
    await saveConfig(config, env);

    await writePresence(env, localTime(10, 30), { engaged: false });
    const absent = await recordActivity(hook, { env, nowMs: localTime(10, 30) });
    assert.equal(absent.due, false);
    assert.equal(absent.reason, 'not-active');

    await writePresence(env, localTime(10, 35), { engaged: true });
    const present = await recordActivity(hook, { env, nowMs: localTime(10, 35) });
    const repeated = await recordActivity(hook, { env, nowMs: localTime(10, 36) });
    assert.equal(present.due, true);
    assert.equal(present.payload.id, 'snack');
    assert.equal(repeated.due, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('bedtime is a two-stage wind-down and bedtime reminder while present', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'snack', 'walk', 'eyes', 'lunch', 'dinner'];
    config.reminderSchedules.bedtime.windDownMinutes = 30;
    await saveConfig(config, env);

    await writePresence(env, localTime(21, 30));
    const windDown = await recordActivity(hook, { env, nowMs: localTime(21, 30) });
    await writePresence(env, localTime(22));
    const bedtime = await recordActivity(hook, { env, nowMs: localTime(22) });
    assert.equal(windDown.due, true);
    assert.equal(windDown.payload.id, 'bedtime');
    assert.equal(windDown.payload.eventId, 'bedtime-wind-down');
    assert.match(windDown.payload.title, /wind/i);
    assert.match(windDown.payload.message, /30 minutes/i);
    assert.equal(bedtime.due, true);
    assert.equal(bedtime.payload.eventId, 'bedtime');
    assert.match(bedtime.payload.title, /bedtime/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('quiet hours suppress an otherwise due presence reminder', async () => {
  const { directory, env } = await tempEnv();
  try {
    const config = defaultConfig();
    config.disabledPresetIds = ['water', 'stretch', 'snack', 'walk', 'bedtime', 'lunch', 'dinner'];
    config.reminderSchedules.eyes.intervalMinutes = 5;
    config.quietHours = { enabled: true, start: '00:00', end: '00:00' };
    await saveConfig(config, env);
    const base = localTime(12);
    await writePresence(env, base, { stretchEngagedMs: 0 });
    await recordActivity(hook, { env, nowMs: base });
    await writePresence(env, base + 5 * 60_000, { stretchEngagedMs: 5 * 60_000 });
    const result = await recordActivity(hook, { env, nowMs: base + 5 * 60_000 });
    assert.equal(result.due, false);
    assert.equal(result.reason, 'quiet-hours');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('session leases discard content and remove the opaque lease on SessionEnd', async () => {
  const { directory, env } = await tempEnv();
  try {
    const rawInput = {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'raw-session-should-not-be-stored',
      prompt: 'secret prompt text',
      tool_input: { password: 'secret tool value' },
      transcript_path: '/private/transcript.jsonl'
    };
    await publishAgentSession(rawInput, { env, nowMs: localTime(12), host: 'codex', awayResetMinutes: 10 });
    const sessionsPath = path.join(env.TOUCH_GRASS_BRIDGE_DIR, 'sessions');
    const files = await readdir(sessionsPath);
    assert.equal(files.length, 1);
    assert.doesNotMatch(files[0], /raw-session/);
    const source = await readFile(path.join(sessionsPath, files[0]), 'utf8');
    const lease = JSON.parse(source);
    assert.deepEqual(Object.keys(lease).sort(), ['active', 'awayResetMinutes', 'host', 'schemaVersion', 'updatedAt']);
    assert.doesNotMatch(source, /secret|raw-session|transcript/i);

    await publishAgentSession(
      { ...rawInput, hook_event_name: 'SessionEnd' },
      { env, nowMs: localTime(13), host: 'codex' }
    );
    assert.deepEqual(await readdir(sessionsPath), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('bedtime and wind-down are previewable with the shared bedtime cat action', async () => {
  const { directory, env } = await tempEnv();
  try {
    const bedtime = await previewReminder('bedtime', { env, companionId: 'nian' });
    const windDown = await previewReminder('wind-down', { env, companionId: 'nian' });
    assert.equal(bedtime.id, 'bedtime');
    assert.equal(windDown.id, 'bedtime');
    assert.equal(windDown.eventId, 'bedtime-wind-down');
    assert.equal(windDown.title, 'Start winding down');
    assert.match(windDown.message, /Bedtime is in 20 minutes/);
    assert.match(bedtime.iconPath, /bedtime\.svg$/);
    assert.match(bedtime.assetPath, /companions\/nian\/bedtime\.gif$/);
    assert.match(windDown.assetPath, /companions\/nian\/bedtime\.gif$/);
    assert.equal(bedtime.companionName, 'Nian');
    assert.equal(bedtime.artPending, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rotate mode makes an independent random companion choice for every reminder', async () => {
  const { directory, env } = await tempEnv();
  try {
    const firstHalf = await previewReminder('water', { env, random: () => 0.2 });
    const secondHalf = await previewReminder('water', { env, random: () => 0.8 });
    const repeatedSecondHalf = await previewReminder('water', { env, random: () => 0.8 });
    assert.equal(firstHalf.companionId, 'nian');
    assert.equal(secondHalf.companionId, 'yuzu');
    assert.equal(repeatedSecondHalf.companionId, 'yuzu');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('preview rejects unknown reminder ids instead of falling back to water', async () => {
  const { directory, env } = await tempEnv();
  try {
    await assert.rejects(previewReminder('unknown-break', { env }), /not available/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
