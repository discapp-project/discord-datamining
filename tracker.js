const fs = require('fs');
const path = require('path');

const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const SEEN_FILE = path.join(__dirname, 'seen_experiments.json');
const ASSETS_FILE = path.join(__dirname, 'last_assets.json');
const ACTIVE_FILE = path.join(__dirname, 'active_experiments.json');
const BASE_URL = 'https://canary.discord.com';
const REQUEST_TIMEOUT_MS = 30000;
const WEBHOOK_RETRIES = 4;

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

function shouldSkipScan(currentAssets, previousAssets, hasActiveSnapshot, forceRescan) {
  return hasActiveSnapshot && !forceRescan && JSON.stringify(currentAssets) === JSON.stringify(previousAssets);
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

async function postWebhook(expId, assetPath, relatedSnippet, configurationClues, variantClues) {
  const summary = summarizeExperiment(expId);
  const fields = [
    {
      name: 'Identifier',
      value: `\`${expId}\``,
      inline: true
    },
    {
      name: 'Source Asset',
      value: `[Open asset](${BASE_URL}${assetPath})`,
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
  if (!WEBHOOK_URL) {
    throw new Error('Missing DISCORD_WEBHOOK_URL secret.');
  }
  if (process.argv.includes('--test-webhook')) {
    await postWebhookTest();
    console.log('Posted an experiment tracker test message. State files were not changed.');
    return;
  }

  const seen = readJsonArray(SEEN_FILE);
  const lastAssets = readJsonArray(ASSETS_FILE);
  const previousActiveExperiments = readJsonArray(ACTIVE_FILE);
  const hasActiveSnapshot = fs.existsSync(ACTIVE_FILE);

  const htmlResponse = await fetchWithTimeout(`${BASE_URL}/app`);
  const html = await htmlResponse.text();
  const assetMatches = [...html.matchAll(/\/assets\/[a-zA-Z0-9._-]+\.js/g)];
  const currentAssets = [...new Set(assetMatches.map(match => match[0]))].sort();

  if (currentAssets.length === 0) {
    throw new Error('No asset scripts found. Discord may have changed its HTML structure.');
  }

  const forceRescan = process.env.FORCE_RESCAN === '1' || !process.env.GITHUB_ACTIONS;
  if (shouldSkipScan(currentAssets, lastAssets, hasActiveSnapshot, forceRescan)) {
    console.log('No new Canary build detected.');
    return;
  }

  if (forceRescan && JSON.stringify(currentAssets) === JSON.stringify(lastAssets)) {
    console.log('No build change detected. Rescanning current assets for removed or unseen experiments...');
  } else {
    console.log('New Canary build detected. Scanning updated scripts...');
  }
  let newFinds = 0;
  const currentExperiments = new Set();

  const assetQueue = [...currentAssets];
  const discoveredAssets = new Set(currentAssets);

  for (let queueIndex = 0; queueIndex < assetQueue.length; queueIndex++) {
    const assetPath = assetQueue[queueIndex];

    const rawResponse = await fetchWithTimeout(`${BASE_URL}${assetPath}`);
    const rawJs = await rawResponse.text();

    for (const nestedAsset of rawJs.matchAll(/\/assets\/[a-zA-Z0-9._-]+\.js/g)) {
      if (!discoveredAssets.has(nestedAsset[0])) {
        discoveredAssets.add(nestedAsset[0]);
        assetQueue.push(nestedAsset[0]);
      }
    }

    const cleanJs = rawJs;
    const expIds = new Set();
    const dateRegex = /["'](\d{4}-(?:0[1-9]|1[0-2])-[a-z0-9][a-z0-9-]{2,})["']|\b(\d{4}-(?:0[1-9]|1[0-2])-[a-z0-9][a-z0-9-]{2,})\b/gi;

    let match;
    while ((match = dateRegex.exec(cleanJs)) !== null) {
      const expId = (match[1] || match[2]).toLowerCase();
      if (isLikelyExperimentId(expId)) {
        expIds.add(expId);
      }
    }

    for (const expId of expIds) {
      currentExperiments.add(expId);

      if (!seen.includes(expId)) {
        await postWebhook(
          expId,
          assetPath,
          getRelatedSnippet(rawJs, expId),
          getConfigurationClues(rawJs, expId),
          getVariantClues(rawJs, expId)
        );
        seen.push(expId);
        writeJsonAtomically(SEEN_FILE, seen);
        newFinds++;
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
  }

  const removedExperiments = hasActiveSnapshot
    ? findRemovedExperiments(previousActiveExperiments, currentExperiments)
    : [];

  for (const expId of removedExperiments) {
    await postExperimentRemoved(expId);
    await new Promise(resolve => setTimeout(resolve, 1500));
  }

  writeJsonAtomically(ASSETS_FILE, [...discoveredAssets].sort());
  writeJsonAtomically(SEEN_FILE, seen);
  writeJsonAtomically(ACTIVE_FILE, [...currentExperiments].sort());
  console.log(`Scan complete. Found ${newFinds} new and ${removedExperiments.length} removed experiment(s).`);
}

if (require.main === module) {
  checkCanary().catch(error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { findRemovedExperiments, shouldSkipScan };
