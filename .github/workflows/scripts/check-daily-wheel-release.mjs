import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const stableTagPattern = /^v1\.6\.\d+$/;
const defaultTimeZone = 'Asia/Shanghai';

function zonedDate(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const value = type => parts.find(part => part.type === type)?.value;
  return `${value('year')}${value('month')}${value('day')}`;
}

export async function githubApi(path) {
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub API ${response.status}: ${path}`);
  return response.json();
}

export async function* releases(api, repository) {
  for (let page = 1; ; page++) {
    const batch = await api(`repos/${repository}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`Cannot list releases of ${repository}`);
    yield* batch;
    if (batch.length < 100) return;
  }
}

export async function v1Base(api, repository) {
  for await (const release of releases(api, repository)) {
    if (release.draft || release.prerelease || !stableTagPattern.test(release.tag_name)) continue;
    const prefix = `1cat_vllm-${release.tag_name.slice(1)}`;
    const asset = release.assets?.find(a =>
      a.state === 'uploaded' && a.size > 0 &&
      (a.name.startsWith(`${prefix}+`) || a.name.startsWith(`${prefix}-`)) &&
      a.name.endsWith('-cp312-cp312-linux_x86_64.whl'));
    if (asset) return { ...release, assets: [asset] };
  }
  throw new Error('No stable v1.6.x release with a compatible wheel');
}

// Compare trees, even if an older rolling tag predates a mirror history rewrite.
export function wheelInputs(ref) {
  if (!/^[a-f0-9]{40}$|^HEAD$/.test(ref)) throw new Error('Invalid source SHA');
  const workflow = execFileSync('git', [
    'show', `${ref}:.github/workflows/full-native-wheel-build.yml`,
  ], { encoding: 'utf8' });
  const hostedBuild = workflow.match(/^  build_official:\n[\s\S]*?(?=^  publish:)/m);
  if (!hostedBuild) throw new Error(`Cannot identify hosted build in ${ref}`);
  return hostedBuild[0] + execFileSync('git', [
    'ls-tree', '-r', '-z', ref, '--', 'vllm', 'csrc', 'cmake', 'requirements',
    'rust', 'third_party', '1cat', 'flash-attention-v100', 'setup.py',
    'pyproject.toml', 'CMakeLists.txt', 'Cargo.toml', 'Cargo.lock', 'build_rust.sh',
    'MANIFEST.in', '.gitmodules', 'rust-toolchain.toml', 'use_existing_torch.py',
    '.github/workflows/scripts/build_native_wheel_in_docker.sh',
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

export async function checkDailyWheelRelease({
  api,
  releaseRepository,
  baseRepository = '1CatAI/1Cat-vLLM',
  buildDate = zonedDate(new Date(), defaultTimeZone),
  inputs = wheelInputs,
  force = false,
}) {
  if (!/^[0-9]{8}$/.test(buildDate)) {
    throw new Error(`Invalid build date: ${buildDate}`);
  }

  const baseTag = (await v1Base(api, baseRepository)).tag_name;

  const dailyTag = `${baseTag}-native-rolling-${buildDate}`;
  const release = await api(
    `repos/${releaseRepository}/releases/tags/${dailyTag}`);
  const wheel = date =>
    `1cat_vllm-${baseTag.slice(1)}.post${date}-cp312-cp312-linux_x86_64.whl`;
  const matchingAsset = release?.assets?.find(asset => asset.name === wheel(buildDate));

  if (matchingAsset &&
      (matchingAsset.state !== 'uploaded' || matchingAsset.size <= 0)) {
    throw new Error(
      `${dailyTag} has an incomplete wheel asset: ${matchingAsset.name}`);
  }

  let unchanged = '';
  if (!matchingAsset && !force && !release) {
    for await (const previous of releases(api, releaseRepository)) {
      const date = previous.tag_name.slice(-8);
      if (previous.draft || !/^\d{8}$/.test(date) || date >= buildDate ||
          previous.tag_name !== `${baseTag}-native-rolling-${date}`) continue;
      // Retry a missing artifact, even when an older release has the same source.
      if (previous.assets?.some(a => a.name === wheel(date) &&
          a.state === 'uploaded' && a.size > 0) &&
          inputs(previous.target_commitish) === inputs('HEAD')) {
        unchanged = previous.tag_name;
      }
      break;
    }
  }
  const shouldBuild = !matchingAsset && !unchanged;
  return {
    base_tag: baseTag,
    daily_tag: dailyTag,
    build_date: buildDate,
    should_build: shouldBuild ? 'true' : 'false',
    wheel_name: matchingAsset?.name ?? '',
    reason: unchanged ? `Wheel inputs unchanged since ${unchanged}; skip.`
      : shouldBuild
      ? `${dailyTag} has no completed wheel yet; build it.`
      : `${dailyTag} already has ${matchingAsset.name}; skip the duplicate build.`,
  };
}

if (process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--base') {
    console.log(JSON.stringify(await v1Base(githubApi, '1CatAI/1Cat-vLLM')));
    process.exit(0);
  }
  const result = await checkDailyWheelRelease({
    api: githubApi,
    releaseRepository: process.env.GITHUB_REPOSITORY,
    force: process.env.FORCE_BUILD === 'true',
    baseRepository: process.env.BASE_RELEASE_REPOSITORY || '1CatAI/1Cat-vLLM',
    buildDate: process.env.BUILD_DATE ||
      zonedDate(new Date(), process.env.ROLLING_TIME_ZONE || defaultTimeZone),
  });
  for (const [key, value] of Object.entries(result)) {
    if (/[\r\n]/.test(String(value))) throw new Error(`Invalid output: ${key}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
  console.log(result.reason);
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Daily rolling wheel check\n\n${result.reason}\n`);
}
