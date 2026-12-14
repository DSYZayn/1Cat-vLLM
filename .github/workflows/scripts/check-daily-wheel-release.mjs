import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const stableTagPattern = /^v(\d+\.\d+\.\d+)$/;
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

export async function checkDailyWheelRelease({
  api,
  releaseRepository,
  baseRepository = '1CatAI/1Cat-vLLM',
  buildDate = zonedDate(new Date(), defaultTimeZone),
}) {
  if (!/^[0-9]{8}$/.test(buildDate)) {
    throw new Error(`Invalid build date: ${buildDate}`);
  }

  const baseRelease = await api(`repos/${baseRepository}/releases/latest`);
  const baseTag = baseRelease?.tag_name ?? '';
  if (!stableTagPattern.test(baseTag)) {
    throw new Error(`Latest release tag is not a stable semantic version: ${baseTag}`);
  }

  const dailyTag = `${baseTag}-native-rolling-${buildDate}`;
  const release = await api(
    `repos/${releaseRepository}/releases/tags/${dailyTag}`);
  const assetSuffix = `.post${buildDate}-cp312-cp312-linux_x86_64.whl`;
  const matchingAsset = (release?.assets ?? []).find(
    asset => asset.name?.endsWith(assetSuffix));

  if (matchingAsset &&
      (matchingAsset.state !== 'uploaded' || matchingAsset.size <= 0)) {
    throw new Error(
      `${dailyTag} has an incomplete wheel asset: ${matchingAsset.name}`);
  }

  const shouldBuild = !matchingAsset;
  return {
    base_tag: baseTag,
    daily_tag: dailyTag,
    build_date: buildDate,
    should_build: shouldBuild ? 'true' : 'false',
    wheel_name: matchingAsset?.name ?? '',
    reason: shouldBuild
      ? `${dailyTag} has no completed wheel yet; build it.`
      : `${dailyTag} already has ${matchingAsset.name}; skip the duplicate build.`,
  };
}

if (process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkDailyWheelRelease({
    api: githubApi,
    releaseRepository: process.env.GITHUB_REPOSITORY,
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
