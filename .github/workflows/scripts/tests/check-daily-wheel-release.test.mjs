import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  checkDailyWheelRelease,
} from '../check-daily-wheel-release.mjs';

const releaseRepository = 'DSYZayn/1Cat-vLLM';
const buildDate = '20261214';
const dailyTag = `v1.6.1-native-rolling-${buildDate}`;
const wheelName =
  `1cat_vllm-1.6.1.post${buildDate}-cp312-cp312-linux_x86_64.whl`;

function release(assets = []) {
  return { tag_name: dailyTag, assets };
}

function setup({ dailyRelease = null, releases = [], latestError = null } = {}) {
  const calls = [];
  return {
    calls,
    options: {
      releaseRepository,
      buildDate,
      api: async path => {
        calls.push(path);
        if (latestError) throw latestError;
        if (path.startsWith('repos/1CatAI/')) {
          return [
            { tag_name: 'v2.3.0' },
            { tag_name: 'v1.6.2', assets: [] },
            { tag_name: 'v1.6.1', assets: [{
              name: '1cat_vllm-1.6.1+cu128-cp312-cp312-linux_x86_64.whl',
              state: 'uploaded', size: 123,
            }] },
          ];
        }
        if (path.includes('releases?')) return releases;
        if (path.endsWith(`/releases/tags/${dailyTag}`)) return dailyRelease;
        throw new Error(`Unexpected API path: ${path}`);
      },
    },
  };
}

test('builds today when the completed daily wheel is absent', async () => {
  const { options, calls } = setup();
  const result = await checkDailyWheelRelease(options);
  assert.equal(result.should_build, 'true');
  assert.equal(result.daily_tag, dailyTag);
  assert.equal(result.wheel_name, '');
  assert.deepEqual(calls, [
    'repos/1CatAI/1Cat-vLLM/releases?per_page=100&page=1',
    `repos/${releaseRepository}/releases/tags/${dailyTag}`,
    `repos/${releaseRepository}/releases?per_page=100&page=1`,
  ]);
});

test('skips a duplicate build when today has a completed wheel', async () => {
  const { options } = setup({
    dailyRelease: release([{
      name: wheelName,
      state: 'uploaded',
      size: 123,
    }]),
  });
  const result = await checkDailyWheelRelease(options);
  assert.equal(result.should_build, 'false');
  assert.equal(result.wheel_name, wheelName);
  assert.match(result.reason, /skip the duplicate build/);
});

test('does not mistake an unrelated release asset for today\'s wheel', async () => {
  const { options } = setup({
    dailyRelease: release([{
      name: '1cat_vllm-1.6.0.post20261213-cp312-cp312-linux_x86_64.whl',
      state: 'uploaded',
      size: 123,
    }]),
  });
  assert.equal((await checkDailyWheelRelease(options)).should_build, 'true');
});

test('fails when today\'s matching asset exists but is incomplete', async () => {
  for (const assetChange of [{ state: 'starter' }, { size: 0 }]) {
    const asset = { name: wheelName, state: 'uploaded', size: 123 };
    Object.assign(asset, assetChange);
    const { options } = setup({ dailyRelease: release([asset]) });
    await assert.rejects(
      checkDailyWheelRelease(options),
      /incomplete wheel asset/);
  }
});

test('fails closed on an invalid base release tag', async () => {
  const { options } = setup();
  options.api = async path => {
    if (path.includes('/releases?')) return [{ tag_name: 'latest' }];
    throw new Error('Daily release lookup must not run');
  };
  await assert.rejects(
    checkDailyWheelRelease(options),
    /No stable v1.6.x/);
});

test('skips unchanged inputs across days but retries changed, forced or missing builds', async () => {
  const previous = {
    tag_name: 'v1.6.1-native-rolling-20261211',
    target_commitish: 'a'.repeat(40),
    assets: [{ name: wheelName.replace(buildDate, '20261211'), state: 'uploaded', size: 10 }],
  };
  const { options } = setup({ releases: [previous] });
  options.inputs = () => 'same contents';
  assert.equal((await checkDailyWheelRelease(options)).should_build, 'false');
  assert.equal((await checkDailyWheelRelease({ ...options, force: true })).should_build, 'true');
  assert.equal((await checkDailyWheelRelease({ ...options, inputs: ref => ref })).should_build, 'true');
  previous.assets = [];
  assert.equal((await checkDailyWheelRelease(options)).should_build, 'true');
});

test('fails closed when the base release API fails', async () => {
  const { options } = setup({ latestError: new Error('GitHub API 503') });
  await assert.rejects(checkDailyWheelRelease(options), /GitHub API 503/);
});

test('keeps an independent schedule for the daily wheel', () => {
  const workflow = readFileSync(
    new URL('../../rolling-wheel.yml', import.meta.url), 'utf8');
  assert.match(workflow, /- cron: '17 10,12,14 \* \* \*'/);
  assert.match(
    workflow,
    /if: needs\.resolve\.outputs\.should_build == 'true'/);
});
