const fs = require('fs');
const path = require('path');

const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const RECORDS_DIR = path.join(__dirname, 'records');
const SEEN_FILE = path.join(RECORDS_DIR, 'seen_experiments.json');
const ASSETS_FILE = path.join(RECORDS_DIR, 'last_assets.json');
const ACTIVE_FILE = path.join(RECORDS_DIR, 'active_experiments.json');
const HOSTS = [
  { key: 'canary', baseUrl: 'https://canary.discord.com' },
  { key: 'production', baseUrl: 'https://discord.com' }
];
const REQUEST_TIMEOUT_MS = 30000;
const WEBHOOK_RETRIES = 4;
const FULL_RESCAN_INTERVAL_MS = 12 * 60 * 60 * 1000;
const MAX_ASSET_FETCH_CONCURRENCY = 12;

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
  if (JSON.stringify(currentAssets) !== JSON.stringify(previousSnapshot.entryAssets)) {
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
  const assetQueue = [...entryAssets];
  const discoveredAssets = new Set(entryAssets);
  let queueIndex = 0;
  let scannedAssetCount = 0;
  let firstError;

  async function worker() {
    while (!firstError) {
      const currentIndex = queueIndex++;
      if (currentIndex >= assetQueue.length) {
        return;
      }

      const assetPath = assetQueue[currentIndex];
      try {
        const rawJs = await fetchAsset(`${baseUrl}${assetPath}`);
        onAsset(assetPath, rawJs);
        scannedAssetCount++;

        for (const discoveredAsset of extractDiscoveredAssetPaths(rawJs)) {
          if (!discoveredAssets.has(discoveredAsset)) {
            discoveredAssets.add(discoveredAsset);
            assetQueue.push(discoveredAsset);
          }
        }
      } catch (error) {
        firstError ||= error;
      }
    }
  }

  const workerCount = Math.min(MAX_ASSET_FETCH_CONCURRENCY, assetQueue.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (firstError) {
    throw firstError;
  }

  return { discoveredAssets, scannedAssetCount };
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

function getRelatedSnippet(rawJs, expId) {
  const expIndex = rawJs.toLowerCase().indexOf(expId);
  if (expIndex < 0) {
    return null;
  }

  const start = Math.max(0, expIndex - 260);
  const end = Math.min(rawJs.length, expIndex + 360);
  return rawJs
    .slice(start, end)
    .replace(/```/g, '``\u200b`')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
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

function getVariantClues(rawJs, expId) {
  const expIndex = rawJs.toLowerCase().indexOf(expId);
  if (expIndex < 0) {
    return [];
  }

  const context = rawJs.slice(expIndex, expIndex + 1600);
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
      .replace(/!1/g, 'false')
      .replace(/\s+/g, '')
      .slice(0, 180);

    clues.push(`Variant ${match[1]}: ${config || 'no config overrides'}`);
  }

  return clues.slice(0, 8);
}

async function postPayload(payload) {
  for (let attempt = 1; attempt <= WEBHOOK_RETRIES; attempt++) {
    try {
      await fetchWithTimeout(WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      return;
    } catch (error) {
      if (attempt === WEBHOOK_RETRIES) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** (attempt - 1)));
    }
  }
}

async function postWebhook(expId, baseUrl, assetPath, relatedSnippet, configurationClues, variantClues) {
  const summary = summarizeExperiment(expId);
  const fields = [
    {
      name: 'Identifier',
      value: `\`${expId}\``,
      inline: true
    },
    {
      name: 'Source Asset',
      value: `[Open asset](${baseUrl}${assetPath})`,
      inline: true
    }
  ];

  if (variantClues.length > 0) {
    fields.push({
      name: 'Variations',
      value: variantClues.map(clue => `\`${clue}\``).join('\n'),
      inline: false
    });
  }

  if (configurationClues.length > 0) {
    fields.push({
      name: 'Configuration Clues',
      value: configurationClues.map(clue => `\`${clue}\``).join(', '),
      inline: false
    });
  }

  if (relatedSnippet) {
    fields.push({
      name: 'Nearby Code',
      value: `\`\`\`js\n${relatedSnippet}\n\`\`\``,
      inline: false
    });
  }

  const payload = {
    embeds: [{
      title: `Experiment: ${summary}`,
      color: 11335368,
      fields
    }]
  };


  await postPayload(payload);
}

async function postExperimentRemoved(expId) {
  const summary = summarizeExperiment(expId);
  await postPayload({
    embeds: [{
      title: `Experiment Removed: ${summary}`,
      description: 'This experiment ID was present in the previous Canary scan but is no longer present in the current assets.',
      color: 15158332,
      fields: [{
        name: 'Identifier',
        value: `\`${expId}\``,
        inline: true
      }]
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

async function checkCanary() {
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

  const seen = new Set(readJsonArray(SEEN_FILE));
  const assetSnapshots = normalizeAssetSnapshots(readJsonFile(ASSETS_FILE, {}));
  const previousActiveExperiments = normalizeActiveSnapshots(readJsonFile(ACTIVE_FILE, {}));
  const hasActiveSnapshot = fs.existsSync(ACTIVE_FILE);
  const forceRescan = process.env.FORCE_RESCAN === '1' || !process.env.GITHUB_ACTIONS;
  const currentActiveExperiments = Object.fromEntries(HOSTS.map(({ key }) => [
    key,
    previousActiveExperiments[key] || []
  ]));
  let totalNewFinds = 0;

  for (const host of HOSTS) {
    const htmlResponse = await fetchWithTimeout(`${host.baseUrl}/app`);
    const html = await htmlResponse.text();
    const currentAssets = extractAssetPaths(html).sort();

    if (currentAssets.length === 0) {
      throw new Error(`No asset scripts found for ${host.key}. Discord may have changed its HTML structure.`);
    }

    const previousSnapshot = assetSnapshots[host.key];
    const decision = getScanDecision(currentAssets, previousSnapshot, forceRescan);
    if (!decision.shouldScan) {
      console.log(`${host.key}: skipped (${decision.reason}); ${currentAssets.length} entry assets.`);
      continue;
    }

    console.log(`${host.key}: scanning (${decision.reason}); ${currentAssets.length} entry assets.`);
    const hostExperiments = new Set();
    const discoveries = new Map();
    let hostNewFinds = 0;

    const { discoveredAssets, scannedAssetCount } = await crawlAssetQueue(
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

    for (const [expId, { assetPath, rawJs }] of discoveries) {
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
          getRelatedSnippet(rawJs, expId),
          getConfigurationClues(rawJs, expId),
          getVariantClues(rawJs, expId)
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
    console.log(`${host.key}: scanned ${scannedAssetCount} assets, found ${hostExperiments.size} IDs, ${newFindsLabel} ${hostNewFinds} new.`);
  }

  const previousExperimentSet = new Set(Object.values(previousActiveExperiments).flat());
  const currentExperimentSet = new Set(Object.values(currentActiveExperiments).flat());
  const removedExperiments = hasActiveSnapshot
    ? findRemovedExperiments([...previousExperimentSet], currentExperimentSet)
    : [];

  for (const expId of removedExperiments) {
    if (dryRun) {
      console.log(`Would report removed experiment ${expId}.`);
    } else if (baselineOnly) {
      console.log(`Baseline: suppressed removal notification for ${expId}.`);
    } else {
      await postExperimentRemoved(expId);
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  }

  if (!dryRun) {
    writeJsonAtomically(ASSETS_FILE, assetSnapshots);
    writeJsonAtomically(SEEN_FILE, [...seen].sort());
    writeJsonAtomically(ACTIVE_FILE, currentActiveExperiments);
  }
  const summary = dryRun
    ? baselineOnly ? 'Would baseline' : 'Would post'
    : baselineOnly ? 'Baselined' : 'Found';
  console.log(`${summary} ${totalNewFinds} new and ${removedExperiments.length} removed experiment(s) across ${HOSTS.length} hosts${dryRun ? '; no state was changed.' : baselineOnly ? '; no messages were sent.' : '.'}`);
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
  extractDiscoveredAssetPaths,
  extractRuntimeChunkPaths,
  findRemovedExperiments,
  getScanDecision,
  isLikelyExperimentId,
  normalizeActiveSnapshots,
  normalizeAssetSnapshots
};
