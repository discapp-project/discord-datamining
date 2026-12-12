const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BASE_URL = 'https://canary.discord.com';
const STATE_FILE = path.join(__dirname, 'last_strings.json');
const REQUEST_TIMEOUT_MS = 30000;
const MAX_ASSETS = 1500;
const WEBHOOK_RETRIES = 4;
const FETCH_RETRIES = 3;

function extractAssetPaths(source) {
  return [...new Set([...source.matchAll(/\/assets\/[a-zA-Z0-9._-]+\.js/g)].map(match => match[0]))];
}

function extractLocaleAssetPaths(source) {
  const runtimeStart = source.indexOf('.u=e=>');
  const runtimeEnd = runtimeStart < 0 ? -1 : source.indexOf(',p.g=', runtimeStart);
  const runtime = runtimeEnd < 0 ? '' : source.slice(runtimeStart, runtimeEnd);
  const hashes = new Map([...runtime.matchAll(/(\d+):"([a-f0-9]{16})"/g)].map(match => [match[1], match[2]]));
  const directHashes = new Map(
    [...runtime.matchAll(/if\((\d+)===e\)return""\+e\+"\.([a-f0-9]{16})\.js"/g)]
      .map(match => [match[1], match[2]])
  );
  const chunkIds = new Set(
    [...source.matchAll(/"en-US":\(\)=>n\.e\((\d+)\)\.then\(n\.bind\(n,\d+\)\)/g)]
      .map(match => match[1])
  );

  return [...chunkIds]
    .filter(chunkId => hashes.has(chunkId) || directHashes.has(chunkId))
    .map(chunkId => directHashes.has(chunkId)
      ? `/assets/${chunkId}.${directHashes.get(chunkId)}.js`
      : `/assets/${hashes.get(chunkId)}.js`);
}

function isLikelyUserFacingText(value) {
  return /\s/.test(value) || /^[A-Z{]/.test(value);
}

function formatMessageValue(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (!Array.isArray(value)) {
    return '';
  }

  return value.map(part => {
    if (typeof part === 'string') {
      return part;
    }
    if (Array.isArray(part) && part[0] === 1 && typeof part[1] === 'string') {
      return `{${part[1]}}`;
    }
    return '';
  }).join('');
}

function isLikelyUserFacingText(value) {
  const text = value.trim();
  if (!text || /^[\d\s.,]+$/.test(text)) {
    return false;
  }
  if (!/\s/.test(text) && text === text.toUpperCase()) {
    return false;
  }
  return /\s/.test(text) || /^[A-Z{]/.test(text);
}

function isGeneratedStringId(id) {
  return /^[A-Za-z0-9/+]{5,8}$/.test(id)
    && /[A-Z/+]/.test(id)
    && !/^\d+$/.test(id)
    && !/^[A-Z][a-z]+$/.test(id);
}

function extractStringCatalog(source) {
  const strings = {};
  const catalogPattern = /JSON\.parse\('((?:\\.|[^'\\])*)'\)/g;

  for (const match of source.matchAll(catalogPattern)) {
    try {
      const catalog = JSON.parse(match[1].replace(/\\'/g, "'"));
      for (const [id, parts] of Object.entries(catalog)) {
        if (!isGeneratedStringId(id)) {
          continue;
        }
        const value = formatMessageValue(parts);
        if (isLikelyUserFacingText(value)) {
          strings[id] = value;
        }
      }
    } catch {
      continue;
    }
  }

  return strings;
}

function findBuildNumber(source) {
  const match = source.match(/\b(?:buildNumber|build_number|BUILD_NUMBER|buildId)\b\s*[:=]\s*["']?(\d{5,8})/i);
  return match ? match[1] : null;
}

function createBuildLabel(buildNumber, assetPaths) {
  if (buildNumber) {
    return buildNumber;
  }

  return crypto
    .createHash('sha256')
    .update([...assetPaths].sort().join('\n'))
    .digest('hex')
    .slice(0, 10);
}

function diffCatalog(previous, current) {
  const added = [];
  const updated = [];

  for (const [id, value] of Object.entries(current)) {
    if (!(id in previous)) {
      added.push([id, value]);
    } else if (previous[id] !== value) {
      updated.push([id, value, previous[id]]);
    }
  }

  return { added, updated };
}

function splitChangeDescriptions(changes, buildLabel) {
  const lines = [];
  if (changes.added.length > 0) {
    lines.push('# Added');
    lines.push(...changes.added.map(([id, value]) => `+ ${id}: ${JSON.stringify(value)}`));
  }
  if (changes.updated.length > 0) {
    lines.push('# Updated');
    for (const [id, value, previousValue] of changes.updated) {
      lines.push(`- ${id}: ${JSON.stringify(previousValue)}`);
      lines.push(`+ ${id}: ${JSON.stringify(value)}`);
    }
  }

  const descriptions = [];
  let chunkLines = [];
  let chunkLength = 0;
  for (const line of lines) {
    const safeLine = line.replace(/```/g, '``\u200b`').slice(0, 900);
    if (chunkLines.length > 0 && chunkLength + safeLine.length + 1 > 3400) {
      descriptions.push(chunkLines.join('\n'));
      chunkLines = [];
      chunkLength = 0;
    }
    chunkLines.push(safeLine);
    chunkLength += safeLine.length + 1;
  }
  if (chunkLines.length > 0) {
    descriptions.push(chunkLines.join('\n'));
  }

  return descriptions.map((description, index) => ({
    title: `New Canary Build ${buildLabel}${descriptions.length > 1 ? ` (${index + 1}/${descriptions.length})` : ''}`,
    color: 5793266,
    description: `\`\`\`diff\n${description}\n\`\`\``
  }));
}

function createWebhookTestEmbed() {
  return {
    title: 'Canary Strings Tracker Test',
    color: 5793266,
    description: '```diff\n# Added\n+ TEST001: "Added string example"\n# Updated\n- TEST002: "Old text"\n+ TEST002: "Updated text"\n```'
  };
}

function createLiveTestEmbed(buildLabel, [id, value]) {
  return {
    title: `Canary Strings Live Test (${buildLabel})`,
    color: 5793266,
    description: `Extracted from the current public Canary catalog:\n\n\`\`\`diff\n+ ${id}: ${JSON.stringify(value).slice(0, 500)}\n\`\`\``
  };
}

function readState() {
  if (!fs.existsSync(STATE_FILE)) {
    return { build: null, strings: {} };
  }

  const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (!state || typeof state !== 'object' || !state.strings || typeof state.strings !== 'object') {
    throw new Error(`${STATE_FILE} must contain an object with a strings object.`);
  }
  return state;
}

function writeStateAtomically(state) {
  const temporaryPath = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(temporaryPath, STATE_FILE);
}

async function fetchText(url) {
  for (let attempt = 1; attempt <= FETCH_RETRIES; attempt++) {
    let response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      if (attempt === FETCH_RETRIES) {
        throw new Error(`Failed to fetch ${url}: ${error.message}`, { cause: error });
      }
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
      continue;
    }

    if (response.ok) {
      return response.text();
    }
    if (attempt === FETCH_RETRIES || (response.status < 500 && response.status !== 429)) {
      throw new Error(`Request failed: ${response.status} ${response.statusText} (${url})`);
    }
    await new Promise(resolve => setTimeout(resolve, response.status === 429 ? 5000 : 1000 * attempt));
  }
}

async function postEmbed(webhookUrl, embed) {
  for (let attempt = 1; attempt <= WEBHOOK_RETRIES; attempt++) {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (response.ok) {
      return;
    }

    if (attempt === WEBHOOK_RETRIES || (response.status < 500 && response.status !== 429)) {
      throw new Error(`Webhook request failed: ${response.status} ${response.statusText}`);
    }

    const retryAfter = response.status === 429
      ? Number((await response.json().catch(() => ({}))).retry_after) * 1000
      : 1000 * 2 ** (attempt - 1);
    await new Promise(resolve => setTimeout(resolve, Math.max(retryAfter || 0, 1000)));
  }
}

async function scanCanary({ dryRun = false, testWebhook = false, testLive = false } = {}) {
  const webhookUrl = process.env.DISCORD_STRINGS_WEBHOOK_URL;
  if (testLive && !webhookUrl) {
    throw new Error('Missing DISCORD_STRINGS_WEBHOOK_URL secret.');
  }
  if (testWebhook) {
    if (!webhookUrl) {
      throw new Error('Missing DISCORD_STRINGS_WEBHOOK_URL secret.');
    }
    await postEmbed(webhookUrl, createWebhookTestEmbed());
    console.log('Posted a test embed. The saved strings catalog was not changed.');
    return;
  }
  if (!webhookUrl && !dryRun) {
    console.log('DISCORD_STRINGS_WEBHOOK_URL is not set; skipping strings tracker.');
    return;
  }

  const html = await fetchText(`${BASE_URL}/app`);
  const queue = extractAssetPaths(html);
  const discoveredAssets = new Set(queue);
  const strings = {};
  let buildNumber = findBuildNumber(html);

  if (queue.length === 0) {
    throw new Error('No JavaScript assets found in Canary app HTML.');
  }

  for (let index = 0; index < queue.length; index++) {
    if (index >= MAX_ASSETS) {
      throw new Error(`Canary asset scan exceeded the ${MAX_ASSETS}-asset safety limit.`);
    }

    const assetPath = queue[index];
    const source = await fetchText(`${BASE_URL}${assetPath}`);
    Object.assign(strings, extractStringCatalog(source));
    buildNumber ||= findBuildNumber(source);

    for (const nestedAsset of extractAssetPaths(source)) {
      if (!discoveredAssets.has(nestedAsset)) {
        discoveredAssets.add(nestedAsset);
        queue.push(nestedAsset);
      }
    }

    for (const localeAsset of extractLocaleAssetPaths(source)) {
      if (!discoveredAssets.has(localeAsset)) {
        discoveredAssets.add(localeAsset);
        queue.push(localeAsset);
      }
    }
  }

  if (Object.keys(strings).length === 0) {
    throw new Error('No generated string entries found; refusing to overwrite the saved catalog.');
  }

  const buildLabel = createBuildLabel(buildNumber, discoveredAssets);
  if (testLive) {
    const sample = Object.entries(strings).sort(([firstId], [secondId]) => firstId.localeCompare(secondId))[0];
    await postEmbed(webhookUrl, createLiveTestEmbed(buildLabel, sample));
    console.log(`Posted one extracted string from Canary build ${buildLabel}. The saved strings catalog was not changed.`);
    return;
  }

  const previousState = readState();
  const nextState = { build: buildLabel, strings };

  if (dryRun) {
    const changes = diffCatalog(previousState.strings, strings);
    console.log(`Dry run for Canary build ${buildLabel}: ${Object.keys(strings).length} strings, ${changes.added.length} added, ${changes.updated.length} updated.`);
    console.log('Sample entries:', JSON.stringify(Object.entries(strings).slice(0, 30), null, 2));
    return;
  }

  if (Object.keys(previousState.strings).length === 0) {
    writeStateAtomically(nextState);
    console.log(`Saved initial strings baseline for Canary build ${buildLabel} (${Object.keys(strings).length} entries).`);
    return;
  }

  const changes = diffCatalog(previousState.strings, strings);
  if (changes.added.length === 0 && changes.updated.length === 0) {
    writeStateAtomically(nextState);
    console.log(`No string changes in Canary build ${buildLabel}.`);
    return;
  }

  const embeds = splitChangeDescriptions(changes, buildLabel);
  for (const embed of embeds) {
    await postEmbed(webhookUrl, embed);
    await new Promise(resolve => setTimeout(resolve, 1200));
  }

  writeStateAtomically(nextState);
  console.log(`Posted ${changes.added.length} added and ${changes.updated.length} updated string(s).`);
}

if (require.main === module) {
  scanCanary({
    dryRun: process.argv.includes('--dry-run'),
    testWebhook: process.argv.includes('--test-webhook'),
    testLive: process.argv.includes('--test-live')
  }).catch(error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  createBuildLabel,
  diffCatalog,
  extractAssetPaths,
  extractLocaleAssetPaths,
  extractStringCatalog,
  createLiveTestEmbed,
  findBuildNumber,
  formatMessageValue,
  isGeneratedStringId,
  isLikelyUserFacingText,
  createWebhookTestEmbed,
  splitChangeDescriptions
};