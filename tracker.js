const fs = require('fs');
const path = require('path');

const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const RECORDS_DIR = path.join(__dirname, 'records');
const SEEN_FILE = path.join(RECORDS_DIR, 'seen_experiments.json');
const ASSETS_FILE = path.join(RECORDS_DIR, 'last_assets.json');
const ACTIVE_FILE = path.join(RECORDS_DIR, 'active_experiments.json');
const HISTORY_FILE = path.join(RECORDS_DIR, 'experiment_history.json');
const SCAN_HISTORY_FILE = path.join(RECORDS_DIR, 'scan_history.json');
const EXPERIMENT_IMAGE_FILE = path.join(__dirname, 'images', 'experiment.png');
const HOSTS = [
  { key: 'canary', baseUrl: 'https://canary.discord.com' },
  { key: 'production', baseUrl: 'https://discord.com' }
];
const REQUEST_TIMEOUT_MS = 30000;
const WEBHOOK_RETRIES = 4;
const FULL_RESCAN_INTERVAL_MS = 12 * 60 * 60 * 1000;
const MAX_ASSET_FETCH_CONCURRENCY = 12;
const MAX_SCAN_HISTORY_ENTRIES = 120;

function readJsonArray(filePath) {
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(value)) {
    throw new Error(`${filePath} must contain a JSON array.`);
  }
  return value;
}

function readJsonFile(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function normalizeAssetSnapshots(value) {
  if (Array.isArray(value)) {
    return {
      canary: {
        entryAssets: value,
        discoveredAssets: value,
        lastFullScanAt: null
      }
    };
  }
  if (!value || typeof value !== 'object') {
    throw new Error(`${ASSETS_FILE} must contain an object keyed by host.`);
  }

  for (const [host, snapshot] of Object.entries(value)) {
    if (!snapshot || !Array.isArray(snapshot.entryAssets) || !Array.isArray(snapshot.discoveredAssets)) {
      throw new Error(`${ASSETS_FILE} has an invalid asset snapshot for ${host}.`);
    }
  }
  return value;
}

function normalizeActiveSnapshots(value) {
  if (Array.isArray(value)) {
    return { canary: value };
  }
  if (!value || typeof value !== 'object') {
    throw new Error(`${ACTIVE_FILE} must contain an object keyed by host.`);
  }

  for (const [host, experiments] of Object.entries(value)) {
    if (!Array.isArray(experiments)) {
      throw new Error(`${ACTIVE_FILE} has an invalid experiment list for ${host}.`);
    }
  }
  return value;
}

function writeJsonAtomically(filePath, value) {
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporaryPath, filePath);
}

async function fetchWithTimeout(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${response.statusText} (${url})`);
  }

  return response;
}

function summarizeExperiment(expId) {
  const withoutDate = expId.replace(/^\d{4}-\d{2}-/, '');
  const words = withoutDate
    .split('-')
    .filter(Boolean)
    .map(word => {
      const abbreviations = {
        cuj: 'CUJ',
        ai: 'AI',
        api: 'API',
        cta: 'CTA',
        dm: 'DM',
        rtm: 'RTM',
        ui: 'UI',
        ux: 'UX'
      };
      return abbreviations[word.toLowerCase()] || word.charAt(0).toUpperCase() + word.slice(1);
    });

  return words.length > 0 ? words.join(' ') : expId;
}

function isLikelyExperimentId(expId) {
  const dateMatch = expId.match(/^(\d{4})-(0[1-9]|1[0-2])-([a-z0-9][a-z0-9-]*)$/i);
  if (!dateMatch) {
    return false;
  }

  const description = dateMatch[3];
  if (/^\d{2}t\d{2}/i.test(description) || /^[a-f0-9]{12,}$/i.test(description)) {
    return false;
  }

  if (description.includes('-')) {
    const segments = description.split('-').filter(Boolean);
    return segments.some(segment => segment.length >= 2);
  }

  return description.length >= 2;
}

function findRemovedExperiments(previousIds, currentIds) {
  const currentSet = new Set(currentIds);
  return previousIds.filter(expId => !currentSet.has(expId));
}

function getScanDecision(currentAssets, previousSnapshot, forceRescan, now = Date.now()) {
  if (forceRescan) {
    return { shouldScan: true, reason: 'forced rescan' };
  }
  if (!previousSnapshot || !Array.isArray(previousSnapshot.entryAssets)) {
    return { shouldScan: true, reason: 'no saved host snapshot' };
  }
  if (currentAssets.length !== previousSnapshot.entryAssets.length ||
      currentAssets.some((assetPath, index) => assetPath !== previousSnapshot.entryAssets[index])) {
    return { shouldScan: true, reason: 'entry assets changed' };
  }

  const lastFullScanAt = Date.parse(previousSnapshot.lastFullScanAt || '');
  if (!Number.isFinite(lastFullScanAt) || now - lastFullScanAt >= FULL_RESCAN_INTERVAL_MS) {
    return { shouldScan: true, reason: 'periodic full scan due' };
  }
  return { shouldScan: false, reason: 'entry assets unchanged' };
}

function extractAssetPaths(source) {
  return [...new Set([...source.matchAll(/\/assets\/[a-zA-Z0-9._-]+\.js/g)].map(match => match[0]))];
}

function extractRuntimeChunkPaths(source) {
  const runtimeStart = source.indexOf('.u=e=>');
  if (runtimeStart < 0) {
    return [];
  }

  const runtimeEnd = source.indexOf(',p.g=', runtimeStart);
  const runtime = runtimeEnd < 0 ? source.slice(runtimeStart, runtimeStart + 50000) : source.slice(runtimeStart, runtimeEnd);
  const hashes = new Map(
    [...runtime.matchAll(/(\d+):"([a-f0-9]{8,64})"/gi)].map(match => [match[1], match[2]])
  );
  const directHashes = new Map(
    [...runtime.matchAll(/if\((\d+)\s*===\s*e\)\s*return""\+e\+"\.([a-f0-9]{8,64})\.js"/gi)]
      .map(match => [match[1], match[2]])
  );
  const chunkIds = new Set([
    ...[...source.matchAll(/\.e\((\d+)\)/g)].map(match => match[1]),
    ...[...source.matchAll(/"en-US":\(\)=>n\.e\((\d+)\)\.then\(n\.bind\(n,\d+\)\)/g)].map(match => match[1])
  ]);

  return [...chunkIds]
    .filter(chunkId => hashes.has(chunkId) || directHashes.has(chunkId))
    .map(chunkId => directHashes.has(chunkId)
      ? `/assets/${chunkId}.${directHashes.get(chunkId)}.js`
      : `/assets/${hashes.get(chunkId)}.js`);
}

function extractDiscoveredAssetPaths(source) {
  return [...new Set([...extractAssetPaths(source), ...extractRuntimeChunkPaths(source)])];
}

async function crawlAssetQueue(baseUrl, entryAssets, onAsset, fetchAsset = async url => {
  const response = await fetchWithTimeout(url);
  return response.text();
}) {
  const discoveredAssets = new Set(entryAssets);
  const assetQueue = [...discoveredAssets];
  let queueIndex = 0;
  let scannedAssetCount = 0;
  const assetCache = new Map();
  const failedAssets = [];

  async function worker() {
    while (true) {
      const currentIndex = queueIndex++;
      if (currentIndex >= assetQueue.length) {
        return;
      }

      const assetPath = assetQueue[currentIndex];
      try {
        const assetUrl = `${baseUrl}${assetPath}`;
        let rawJs = assetCache.get(assetUrl);
        if (rawJs === undefined) {
          rawJs = await fetchAsset(assetUrl);
          assetCache.set(assetUrl, rawJs);
        }
        onAsset(assetPath, rawJs);
        scannedAssetCount++;

        for (const discoveredAsset of extractDiscoveredAssetPaths(rawJs)) {
          if (!discoveredAssets.has(discoveredAsset)) {
            discoveredAssets.add(discoveredAsset);
            assetQueue.push(discoveredAsset);
          }
        }
      } catch (error) {
        failedAssets.push({ assetPath, error: error.message || String(error) });
      }
    }
  }

  const workerCount = Math.min(MAX_ASSET_FETCH_CONCURRENCY, assetQueue.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return { discoveredAssets, scannedAssetCount, failedAssets };
}

function getConfigurationClues(rawJs, expId) {
  const expIndex = rawJs.toLowerCase().indexOf(expId);
  if (expIndex < 0) {
    return [];
  }

  const start = Math.max(0, expIndex - 260);
  const end = Math.min(rawJs.length, expIndex + 360);
  const context = rawJs.slice(start, end);

  return [...context.matchAll(/["']([a-zA-Z][a-zA-Z0-9_-]{2,})["']\s*[:]\s*(true|false|\d+(?:\.\d+)?)/g)]
    .map(match => `${match[1]}=${match[2]}`)
    .filter((clue, index, all) => all.indexOf(clue) === index)
    .slice(0, 5);
}

function getExperimentScope(rawJs, expId) {
  const expIndex = rawJs.toLowerCase().indexOf(expId.toLowerCase());
  if (expIndex < 0) {
    return 'Unknown';
  }

  const context = rawJs.slice(Math.max(0, expIndex - 1600), expIndex + 1600);
  const kindMatch = context.match(/kind\s*:\s*["'](user|guild|channel)["']/i);
  if (!kindMatch) {
    return 'Unknown';
  }

  const kind = kindMatch[1].toLowerCase();
  if (kind === 'user') {
    return 'User';
  }
  return kind === 'channel' ? 'Channel/Guild' : 'Guild';
}

function getRelatedDatamineInfo(rawJs, expId) {
  const expIndex = rawJs.toLowerCase().indexOf(expId.toLowerCase());
  if (expIndex < 0) {
    return [];
  }

  const context = rawJs.slice(Math.max(0, expIndex - 700), expIndex + 2200);
  const clues = [];

  const scopeMatch = context.match(/kind\s*:\s*["'](user|guild|channel)["']/i);
  if (scopeMatch) {
    const scope = scopeMatch[1].toLowerCase();
    clues.push(`Assignment target: ${scope === 'guild' ? 'Server/guild' : scope === 'channel' ? 'Channel' : 'User/account'}`);
  }

  if (/autoTrackExposure\s*:\s*(false|!1)/i.test(context)) {
    clues.push('Exposure tracking: Disabled');
  } else if (/autoTrackExposure\s*:\s*(true|!0)/i.test(context)) {
    clues.push('Exposure tracking: Enabled');
  }

  for (const match of context.matchAll(/(?:\/api\/)[a-zA-Z0-9@{}_.:-]+(?:\/[a-zA-Z0-9@{}_.:-]+){1,12}/g)) {
    clues.push(`API route: ${match[0]}`);
  }

  for (const match of context.matchAll(/\b(?:location|channelId|guildId|ownerId|userId|applicationId)\s*[:=]\s*["']([a-zA-Z0-9_.:{}-]+)["']/g)) {
    clues.push(`Location hint: ${match[1]}`);
  }

  const behaviorCalls = [];
  if (/\.?(?:useConfig|getConfig)\s*\(/i.test(context)) behaviorCalls.push('useConfig/getConfig');
  if (/\.?(?:useAssignment|getAssignment)\s*\(/i.test(context)) behaviorCalls.push('useAssignment/getAssignment');
  if (/getAssignment\s*\(/i.test(context)) behaviorCalls.push('Assignment lookup');
  if (behaviorCalls.length > 0) {
    clues.push(`Behavior API: ${[...new Set(behaviorCalls)].join(', ')}`);
  }

  return [...new Set(clues)].slice(0, 8);
}

function findMatchingBrace(text, openingBraceIndex) {
  let depth = 0;
  for (let index = openingBraceIndex; index < text.length; index++) {
    if (text[index] === '{') {
      depth++;
    } else if (text[index] === '}') {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function normalizeExperimentHistory(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${HISTORY_FILE} must contain an object keyed by experiment ID.`);
  }
  for (const [expId, history] of Object.entries(value)) {
    if (!history || typeof history !== 'object' || !Array.isArray(history.hosts)) {
      throw new Error(`${HISTORY_FILE} has an invalid history entry for ${expId}.`);
    }
  }
  return value;
}

function getAssetHash(assetPath) {
  const match = assetPath.match(/\/assets\/([^/]+)$/i);
  if (match) {
    const hashMatch = match[1].match(/^(?:\d+\.)?([a-f0-9]{8,})\.js$/i);
    if (hashMatch) return hashMatch[1];
  }
  const fallbackMatch = assetPath.match(/\.([a-f0-9]{8,})\.js$/i);
  return fallbackMatch ? fallbackMatch[1] : 'Unknown';
}

function getVariantClues(rawJs, expId) {
  const expIndex = rawJs.toLowerCase().indexOf(expId);
  if (expIndex < 0) {
    return [];
  }

  const context = rawJs.slice(Math.max(0, expIndex - 500), expIndex + 2200);
  const variationsMatch = context.match(/variations\s*:\s*\{/);
  if (!variationsMatch) {
    return [];
  }

  const variationsBraceIndex = context.indexOf('{', variationsMatch.index);
  const variationsEndIndex = findMatchingBrace(context, variationsBraceIndex);
  if (variationsEndIndex < 0) {
    return [];
  }

  const variationsContent = context.slice(variationsBraceIndex + 1, variationsEndIndex);
  const clues = [];

  for (const match of variationsContent.matchAll(/(?:^|,)(\d+)\s*:\s*\{/g)) {
    const configBraceIndex = variationsContent.indexOf('{', match.index + match[0].indexOf('{'));
    const configEndIndex = findMatchingBrace(variationsContent, configBraceIndex);
    if (configEndIndex < 0) {
      continue;
    }

    const config = variationsContent
      .slice(configBraceIndex + 1, configEndIndex)
      .replace(/!0/g, 'true')
      .replace(/!1/g, 'false');
    const booleans = [...config.matchAll(/(?:^|[,\s{])(?:["']?[a-zA-Z][a-zA-Z0-9_-]*["']?)\s*:\s*(true|false)(?:[,\s}]|$)/gi)]
      .map(booleanMatch => booleanMatch[1].toLowerCase());

    if (booleans.length > 0) {
      clues.push(`Variant ${match[1]}: ${[...new Set(booleans)].join(', ')}`);
    }
  }

  return clues.slice(0, 8);
}

function getExperimentDetails(rawJs, expId, assetPath) {
  const expIndex = rawJs.toLowerCase().indexOf(expId.toLowerCase());
  if (expIndex < 0) {
    return {
      hash: getAssetHash(assetPath),
      scope: 'Unknown',
      variants: [],
      defaultConfig: [],
      exposureTracking: 'Unknown',
      apiRoutes: [],
      locationHints: [],
      behaviorApis: []
    };
  }

  const context = rawJs.slice(Math.max(0, expIndex - 700), expIndex + 2200);
  const defaultMatch = context.match(/defaultConfig\s*:\s*\{([^}]*)\}/i);
  const defaultConfig = defaultMatch
    ? [...defaultMatch[1].matchAll(/([a-zA-Z][a-zA-Z0-9_-]*)\s*:\s*(true|false|\d+(?:\.\d+)?)/gi)]
      .map(match => `${match[1]}=${match[2].toLowerCase()}`)
      .filter((clue, index, all) => all.indexOf(clue) === index)
      .slice(0, 8)
    : [];

  let exposureTracking = 'Unknown';
  if (/autoTrackExposure\s*:\s*(false|!1)/i.test(context)) exposureTracking = 'Disabled';
  if (/autoTrackExposure\s*:\s*(true|!0)/i.test(context)) exposureTracking = 'Enabled';

  const apiRoutes = [...new Set([...context.matchAll(/(?:\/api\/)[a-zA-Z0-9@{}_.:-]+(?:\/[a-zA-Z0-9@{}_.:-]+){1,12}/g)].map(match => match[0]))].slice(0, 4);
  const locationHints = [...new Set([...context.matchAll(/\b(?:location|channelId|guildId|ownerId|userId|applicationId)\s*[:=]\s*["']([a-zA-Z0-9_.:{}-]+)["']/g)].map(match => match[1]))].slice(0, 4);
  const behaviorApis = [];
  if (/\.?(?:useConfig|getConfig)\s*\(/i.test(context)) behaviorApis.push('useConfig/getConfig');
  if (/\.?(?:useAssignment|getAssignment)\s*\(/i.test(context)) behaviorApis.push('useAssignment/getAssignment');

  return {
    hash: getAssetHash(assetPath),
    scope: getExperimentScope(rawJs, expId),
    variants: getVariantClues(rawJs, expId),
    defaultConfig,
    exposureTracking,
    apiRoutes,
    locationHints,
    behaviorApis: [...new Set(behaviorApis)]
  };
}

async function postPayload(payload, attachmentPath = null) {
  for (let attempt = 1; attempt <= WEBHOOK_RETRIES; attempt++) {
    try {
      let response;
      if (attachmentPath && fs.existsSync(attachmentPath)) {
        const form = new FormData();
        form.append('payload_json', JSON.stringify(payload));
        form.append('files[0]', new Blob([fs.readFileSync(attachmentPath)], { type: 'image/png' }), path.basename(attachmentPath));
        response = await fetch(WEBHOOK_URL, {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
      } else {
        response = await fetch(WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
      }
      if (!response.ok) {
        const error = new Error(`Webhook request failed: ${response.status} ${response.statusText}`);
        if (response.status === 429) {
          error.retryAfterSeconds = Number(response.headers.get('retry-after')) || 1;
        }
        throw error;
      }
      return;
    } catch (error) {
      if (attempt === WEBHOOK_RETRIES) {
        throw error;
      }
      const retryAfterSeconds = Number(error.retryAfterSeconds);
      const delayMs = Number.isFinite(retryAfterSeconds)
        ? retryAfterSeconds * 1000
        : 1000 * 2 ** (attempt - 1);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

async function postWebhook(expId, baseUrl, assetPath, experimentScope, relatedDatamineInfo, configurationClues, variantClues, rawJs = null, hostKey = 'unknown', status = 'New', historyEntry = null) {
  const summary = summarizeExperiment(expId);
  const details = rawJs ? getExperimentDetails(rawJs, expId, assetPath) : null;
  const now = new Date();
  const firstSeen = historyEntry?.firstSeen ? Date.parse(historyEntry.firstSeen) : now.getTime();
  const activeDays = Number.isFinite(firstSeen) ? Math.max(0, Math.floor((now.getTime() - firstSeen) / 86400000)) : 0;
  const stability = activeDays >= 30 ? 'Stable' : activeDays >= 7 ? 'Established' : 'New';
  const fields = [
    {
      name: 'Type',
      value: `\`${experimentScope}\``,
      inline: true
    },
    {
      name: 'Status',
      value: `\`${status}\``,
      inline: true
    },
    {
      name: 'Hash',
      value: `\`${getAssetHash(assetPath)}\``,
      inline: true
    }
  ];

  if (variantClues.length > 0) {
    fields.push({
      name: 'Variants',
      value: variantClues.map(clue => `\`${clue}\``).join('\n'),
      inline: false
    });
  }

  fields.push({
    name: 'Source',
    value: `[Open ${hostKey} asset](${baseUrl}${assetPath})`,
    inline: false
  });

  const payload = {
    embeds: [{
      title: `Experiment: ${summary}`,
      description: `\`${expId}\``,
      color: 11335368,
      thumbnail: { url: 'attachment://experiment.png' },
      fields,
      timestamp: now.toISOString(),
      footer: { text: `Discord Experiments • ${hostKey}` }
    }]
  };


  await postPayload(payload, EXPERIMENT_IMAGE_FILE);
}

async function postExperimentRemoved(expId) {
  const summary = summarizeExperiment(expId);
  const removedAt = new Date();
  await postPayload({
    embeds: [{
      title: `Experiment Removed: ${summary}`,
      description: 'This experiment ID was present in the previous host scans but is no longer present in the current Canary or production assets.',
      color: 15158332,
      fields: [{
        name: 'Identifier',
        value: `\`${expId}\``,
        inline: true
      }, {
        name: 'Status',
        value: '`Removed`',
        inline: true
      }],
      timestamp: removedAt.toISOString(),
      footer: { text: 'Discord Experiments' }
    }]
  });
}

async function postWebhookTest() {
  await postPayload({
    embeds: [{
      title: 'Experiment Tracker Test',
      description: 'Webhook delivery test. No experiment state was changed.',
      color: 11335368
    }]
  });
}

async function postLiveDatamineEmbed(expId) {
  const host = HOSTS[0];
  const htmlResponse = await fetchWithTimeout(`${host.baseUrl}/app`);
  const html = await htmlResponse.text();
  const entryAssets = extractAssetPaths(html).sort();
  if (entryAssets.length === 0) {
    throw new Error('No Canary asset scripts found.');
  }

  let foundAsset = null;
  let foundSource = null;
  await crawlAssetQueue(host.baseUrl, entryAssets, (assetPath, rawJs) => {
    if (!foundSource && rawJs.toLowerCase().includes(expId.toLowerCase())) {
      foundAsset = assetPath;
      foundSource = rawJs;
    }
  });

  if (!foundSource) {
    throw new Error(`Experiment ID ${expId} was not found in the live Canary assets.`);
  }

  await postWebhook(
    expId,
    host.baseUrl,
    foundAsset,
    getExperimentScope(foundSource, expId),
    getRelatedDatamineInfo(foundSource, expId),
    getConfigurationClues(foundSource, expId),
    getVariantClues(foundSource, expId),
    foundSource,
    host.key,
    'Live'
  );
  console.log(`Posted live datamine embed for ${expId} from ${foundAsset}. State files were not changed.`);
}

async function printHelp() {
  console.log(`Discord Experiment Tracker

Usage:
  node tracker.js [options]

Options:
  --dry-run          Scan and print discoveries without webhook posts or state writes
  --baseline         Record discoveries without sending webhook messages
  --test-webhook     Send a webhook delivery test
  --datamine-embed=ID  Post live details for one experiment ID
  --help             Show this help
`);
}

async function checkCanary() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    await printHelp();
    return;
  }

  const dryRun = process.argv.includes('--dry-run');
  const baselineOnly = process.argv.includes('--baseline');
  if (!WEBHOOK_URL && !dryRun && !baselineOnly) {
    throw new Error('Missing DISCORD_WEBHOOK_URL secret.');
  }
  if (process.argv.includes('--test-webhook')) {
    await postWebhookTest();
    console.log('Posted an experiment tracker test message. State files were not changed.');
    return;
  }

  const datamineEmbedArg = process.argv.find(argument => argument.startsWith('--datamine-embed'));
  if (datamineEmbedArg) {
    const separatorIndex = datamineEmbedArg.indexOf('=');
    const expId = separatorIndex >= 0
      ? datamineEmbedArg.slice(separatorIndex + 1)
      : '2026-12-contextual-mention-badge-colors';
    await postLiveDatamineEmbed(expId);
    return;
  }

  const seen = new Set(readJsonArray(SEEN_FILE));
  const assetSnapshots = normalizeAssetSnapshots(readJsonFile(ASSETS_FILE, {}));
  const previousActiveExperiments = normalizeActiveSnapshots(readJsonFile(ACTIVE_FILE, {}));
  const experimentHistory = fs.existsSync(HISTORY_FILE)
    ? normalizeExperimentHistory(readJsonFile(HISTORY_FILE, {}))
    : {};
  const scanHistory = fs.existsSync(SCAN_HISTORY_FILE) ? readJsonArray(SCAN_HISTORY_FILE) : [];
  const hasActiveSnapshot = fs.existsSync(ACTIVE_FILE);
  const forceRescan = process.env.FORCE_RESCAN === '1' || !process.env.GITHUB_ACTIONS;
  const currentActiveExperiments = Object.fromEntries(HOSTS.map(({ key }) => [
    key,
    previousActiveExperiments[key] || []
  ]));
  let totalNewFinds = 0;
  const scanStartedAt = Date.now();

  const scanResults = await Promise.all(HOSTS.map(async host => {
    const hostStartedAt = Date.now();
    const htmlResponse = await fetchWithTimeout(`${host.baseUrl}/app`);
    const html = await htmlResponse.text();
    const currentAssets = extractAssetPaths(html).sort();

    if (currentAssets.length === 0) {
      throw new Error(`No asset scripts found for ${host.key}. Discord may have changed its HTML structure.`);
    }

    const previousSnapshot = assetSnapshots[host.key];
    const decision = getScanDecision(currentAssets, previousSnapshot, forceRescan);
    if (!decision.shouldScan) {
      return { host, currentAssets, decision, skipped: true, elapsedMs: Date.now() - hostStartedAt };
    }

    const hostExperiments = new Set();
    const discoveries = new Map();

    const { discoveredAssets, scannedAssetCount, failedAssets } = await crawlAssetQueue(
      host.baseUrl,
      currentAssets,
      (assetPath, rawJs) => {
        const expIds = new Set();
        const dateRegex = /["'](\d{4}-(?:0[1-9]|1[0-2])-[a-z0-9][a-z0-9-]{2,})["']|\b(\d{4}-(?:0[1-9]|1[0-2])-[a-z0-9][a-z0-9-]{2,})\b/gi;

        let match;
        while ((match = dateRegex.exec(rawJs)) !== null) {
          const expId = (match[1] || match[2]).toLowerCase();
          if (isLikelyExperimentId(expId)) {
            expIds.add(expId);
          }
        }

        for (const expId of expIds) {
          hostExperiments.add(expId);
          if (!discoveries.has(expId)) {
            discoveries.set(expId, { assetPath, rawJs });
          }
        }
      }
    );

    return {
      host,
      currentAssets,
      decision,
      hostExperiments,
      discoveries,
      discoveredAssets,
      scannedAssetCount,
      failedAssets,
      elapsedMs: Date.now() - hostStartedAt,
      skipped: false
    };
  }));

  for (const scanResult of scanResults) {
    const { host, currentAssets, decision, skipped } = scanResult;
    if (skipped) {
      console.log(`${host.key}: skipped (${decision.reason}); ${currentAssets.length} entry assets.`);
      continue;
    }

    console.log(`${host.key}: scanning (${decision.reason}); ${currentAssets.length} entry assets.`);
    const { hostExperiments, discoveries, discoveredAssets, scannedAssetCount, failedAssets, elapsedMs } = scanResult;
    if (failedAssets.length > 0) {
      console.log(`${host.key}: ${failedAssets.length} asset(s) failed; continuing with ${scannedAssetCount} successful fetch(es).`);
    }
    let hostNewFinds = 0;

    for (const [expId, { assetPath, rawJs }] of discoveries) {
      const previousEntry = experimentHistory[expId];
      const details = getExperimentDetails(rawJs, expId, assetPath);
      const status = !previousEntry
        ? 'New'
        : previousEntry.status === 'Removed'
          ? 'Reintroduced'
          : 'Active';
      const nowIso = new Date().toISOString();
      const changeNotes = [];
      const previousSource = previousEntry?.sources?.[host.key];
      const trackedFields = {
        scope: 'Scope',
        variants: 'Variants',
        defaultConfig: 'Default configuration',
        exposureTracking: 'Exposure tracking',
        apiRoutes: 'API routes',
        locationHints: 'Location hints',
        behaviorApis: 'Behavior APIs'
      };
      for (const [field, label] of Object.entries(trackedFields)) {
        if (previousSource?.details?.[field] !== undefined &&
            JSON.stringify(previousSource.details[field]) !== JSON.stringify(details[field])) {
          changeNotes.push(`${label} changed on ${host.key}`);
        }
      }
      if (previousSource?.hash && previousSource.hash !== details.hash) {
        changeNotes.push(`Asset hash changed on ${host.key}`);
      }
      if (previousSource?.assetPath && previousSource.assetPath !== assetPath) {
        changeNotes.push(`Source asset changed on ${host.key}`);
      }
      const sources = {
        ...(previousEntry?.sources || {}),
        [host.key]: {
          assetPath,
          hash: details.hash,
          firstSeenAt: previousSource?.firstSeenAt || nowIso,
          lastSeenAt: nowIso,
          details: {
            scope: details.scope,
            variants: details.variants,
            defaultConfig: details.defaultConfig,
            exposureTracking: details.exposureTracking,
            apiRoutes: details.apiRoutes,
            locationHints: details.locationHints,
            behaviorApis: details.behaviorApis
          }
        }
      };
      const historyEntry = previousEntry
        ? {
            ...previousEntry,
            lastSeen: nowIso,
            hosts: [...new Set([...(previousEntry.hosts || []), host.key])].sort(),
            status: 'Active',
            ...details,
            sources,
            changes: [...(previousEntry.changes || []), ...changeNotes].slice(-20)
          }
        : {
            firstSeen: nowIso,
            lastSeen: nowIso,
            hosts: [host.key],
            status: 'Active',
            ...details,
            sources,
            changes: []
          };
      experimentHistory[expId] = historyEntry;
      if (seen.has(expId)) {
        continue;
      }

      hostNewFinds++;
      totalNewFinds++;
      if (dryRun) {
        seen.add(expId);
        const action = baselineOnly ? 'would baseline' : 'would post';
        console.log(`${host.key}: ${action} ${expId} from ${assetPath}.`);
      } else if (baselineOnly) {
        seen.add(expId);
        console.log(`${host.key}: baselined ${expId} without posting.`);
      } else {
        await postWebhook(
          expId,
          host.baseUrl,
          assetPath,
          getExperimentScope(rawJs, expId),
          getRelatedDatamineInfo(rawJs, expId),
          getConfigurationClues(rawJs, expId),
          getVariantClues(rawJs, expId),
          rawJs,
          host.key,
          status,
          historyEntry
        );
        seen.add(expId);
        writeJsonAtomically(SEEN_FILE, [...seen].sort());
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }

    currentActiveExperiments[host.key] = [...hostExperiments].sort();
    assetSnapshots[host.key] = {
      entryAssets: currentAssets,
      discoveredAssets: [...discoveredAssets].sort(),
      lastFullScanAt: new Date().toISOString()
    };
    const newFindsLabel = dryRun
      ? baselineOnly ? 'would baseline' : 'would post'
      : baselineOnly ? 'baselined' : 'posted';
    console.log(`${host.key}: scanned ${scannedAssetCount} assets, found ${hostExperiments.size} IDs, ${newFindsLabel} ${hostNewFinds} new (${elapsedMs}ms).`);
  }

  const previousExperimentSet = new Set(Object.values(previousActiveExperiments).flat());
  const currentExperimentSet = new Set(Object.values(currentActiveExperiments).flat());
  const removedExperiments = hasActiveSnapshot
    ? findRemovedExperiments([...previousExperimentSet], currentExperimentSet)
    : [];

  for (const expId of removedExperiments) {
    if (experimentHistory[expId]) {
      experimentHistory[expId] = {
        ...experimentHistory[expId],
        lastSeen: new Date().toISOString(),
        status: 'Removed'
      };
    }
    if (dryRun) {
      console.log(`Would report removed experiment ${expId}.`);
    } else if (baselineOnly) {
      console.log(`Baseline: suppressed removal notification for ${expId}.`);
    } else {
      await postExperimentRemoved(expId);
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }

  const scanRecord = {
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - scanStartedAt,
    activeExperimentCount: currentExperimentSet.size,
    newExperimentCount: totalNewFinds,
    removedExperimentCount: removedExperiments.length,
    hosts: Object.fromEntries(scanResults.map(scanResult => {
      const hostKey = scanResult.host.key;
      return [hostKey, {
        skipped: scanResult.skipped,
        reason: scanResult.decision.reason,
        experimentCount: scanResult.hostExperiments?.size ?? (previousActiveExperiments[hostKey] || []).length,
        entryAssetCount: scanResult.currentAssets.length,
        discoveredAssetCount: scanResult.discoveredAssets?.size ?? assetSnapshots[hostKey]?.discoveredAssets?.length ?? 0,
        scannedAssetCount: scanResult.scannedAssetCount ?? 0,
        failedAssetCount: scanResult.failedAssets?.length ?? 0,
        elapsedMs: scanResult.elapsedMs
      }];
    }))
  };
  scanHistory.push(scanRecord);
  if (scanHistory.length > MAX_SCAN_HISTORY_ENTRIES) {
    scanHistory.splice(0, scanHistory.length - MAX_SCAN_HISTORY_ENTRIES);
  }

  if (!dryRun) {
    writeJsonAtomically(ASSETS_FILE, assetSnapshots);
    writeJsonAtomically(SEEN_FILE, [...seen].sort());
    writeJsonAtomically(ACTIVE_FILE, currentActiveExperiments);
    writeJsonAtomically(HISTORY_FILE, experimentHistory);
    writeJsonAtomically(SCAN_HISTORY_FILE, scanHistory);
  }
  const summary = dryRun
    ? baselineOnly ? 'Would baseline' : 'Would post'
    : baselineOnly ? 'Baselined' : 'Found';
  console.log(`${summary} ${totalNewFinds} new and ${removedExperiments.length} removed experiment(s) across ${HOSTS.length} hosts in ${Date.now() - scanStartedAt}ms${dryRun ? '; no state was changed.' : baselineOnly ? '; no messages were sent.' : '.'}`);
}

if (require.main === module) {
  checkCanary().catch(error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  extractAssetPaths,
  crawlAssetQueue,
  getExperimentScope,
  getRelatedDatamineInfo,
  extractDiscoveredAssetPaths,
  extractRuntimeChunkPaths,
  findRemovedExperiments,
  getScanDecision,
  isLikelyExperimentId,
  normalizeActiveSnapshots,
  normalizeAssetSnapshots,
  getAssetHash,
  getVariantClues,
  getExperimentDetails,
  normalizeExperimentHistory
};
