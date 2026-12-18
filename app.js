const recordsPath = './records/';
const listElement = document.querySelector('#experiment-list');
const searchInput = document.querySelector('#search-input');
const statusFilter = document.querySelector('#status-filter');
const importantFilter = document.querySelector('#important-filter');
const hostFilter = document.querySelector('#host-filter');
const typeFilter = document.querySelector('#type-filter');
const sortFilter = document.querySelector('#sort-filter');
const defaultSort = 'first-newest';
const sortOptions = new Set(['first-newest', 'first-oldest', 'last-newest', 'last-oldest']);
const statusOptions = new Set(['all', 'active', 'inactive']);
const hostOptions = new Set(['all', 'canary', 'production']);

let experiments = [];

async function loadJson(fileName, optional = false) {
  const response = await fetch(`${recordsPath}${fileName}`, { cache: 'no-store' });
  if (optional && response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not load ${fileName} (${response.status}).`);
  return response.json();
}

function prettifyId(id) {
  const words = id.replace(/^\d{4}-\d{2}-/, '').split('-').filter(Boolean);
  const abbreviations = new Map([['api', 'API'], ['ai', 'AI'], ['dm', 'DM'], ['ui', 'UI'], ['ux', 'UX'], ['ios', 'iOS'], ['gpu', 'GPU'], ['hdr', 'HDR'], ['http', 'HTTP'], ['av1', 'AV1'], ['cta', 'CTA'], ['rtm', 'RTM']]);
  return words.map(word => abbreviations.get(word.toLowerCase()) || word.charAt(0).toUpperCase() + word.slice(1)).join(' ') || id;
}

function formatDate(value, id) {
  const date = value ? new Date(value) : new Date(`${id.slice(0, 7)}-01T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric', ...(value ? { day: 'numeric' } : {}) }).format(date);
}

function buildExperiments(seenIds, activeByHost, history, importantExperiments) {
  const hostsById = new Map();
  const importantById = new Map(importantExperiments.map(entry => [entry.id, entry]));
  for (const [host, ids] of Object.entries(activeByHost)) {
    for (const id of ids) {
      const hosts = hostsById.get(id) || [];
      hosts.push(host);
      hostsById.set(id, hosts);
    }
  }

  const ids = new Set([...seenIds, ...hostsById.keys(), ...Object.keys(history || {})]);
  return [...ids].map(id => {
    const entry = history?.[id] || {};
    const annotation = importantById.get(id);
    const hosts = [...new Set([...(entry.hosts || []), ...(hostsById.get(id) || [])])].sort();
    const isActive = hostsById.has(id);
    const status = isActive ? 'Active' : 'Inactive';
    const sourceValues = Object.values(entry.sources || {}).flatMap(source => [source.assetPath, source.hash]);
    const searchable = [
      id, prettifyId(id), status, ...hosts, ...(entry.variants || []), ...(entry.defaultConfig || []),
      ...(entry.apiRoutes || []), ...(entry.locationHints || []), ...(entry.behaviorApis || []),
      entry.scope, entry.exposureTracking, ...sourceValues, ...(entry.changes || []), annotation?.description
    ].join(' ').toLowerCase();
    return {
      id,
      name: prettifyId(id),
      hosts,
      status,
      important: Boolean(annotation),
      description: annotation?.description || '',
      firstSeen: entry.firstSeen || null,
      lastSeen: entry.lastSeen || entry.firstSeen || null,
      details: entry,
      searchable
    };
  });
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function appendDetailField(container, label, value) {
  const values = Array.isArray(value) ? value.filter(Boolean) : [value].filter(Boolean);
  if (!values.length) return;
  const item = makeElement('div', 'detail-item');
  item.append(makeElement('dt', '', label), makeElement('dd', '', values.join(' · ')));
  container.append(item);
}

function makeExperimentDetails(experiment) {
  const disclosure = makeElement('details', 'experiment-details');
  disclosure.append(makeElement('summary', '', 'Details'));
  const embed = makeElement('section', 'metadata-embed');
  const header = makeElement('div', 'embed-header');
  const image = makeElement('img', 'embed-image');
  image.src = 'images/data-info.png';
  image.alt = '';
  const identity = makeElement('div', 'embed-identity');
  identity.append(makeElement('strong', 'embed-title', experiment.name));
  identity.append(makeElement('code', 'embed-id', experiment.id));
  header.append(image, identity);
  const panel = makeElement('dl', 'details-grid');
  const entry = experiment.details;
  appendDetailField(panel, 'Type', entry.scope);
  appendDetailField(panel, 'Status', experiment.status);
  appendDetailField(panel, 'First seen', formatDate(experiment.firstSeen, experiment.id));
  appendDetailField(panel, 'Last seen', formatDate(experiment.lastSeen, experiment.id));
  appendDetailField(panel, 'Exposure tracking', entry.exposureTracking);
  appendDetailField(panel, 'Asset hash', entry.hash);
  appendDetailField(panel, 'Default configuration', entry.defaultConfig);
  appendDetailField(panel, 'Variants', entry.variants);
  appendDetailField(panel, 'API routes', entry.apiRoutes);
  appendDetailField(panel, 'Behavior APIs', entry.behaviorApis);
  appendDetailField(panel, 'Location hints', entry.locationHints);
  appendDetailField(panel, 'Changes', entry.changes);

  for (const [host, source] of Object.entries(entry.sources || {})) {
    if (!source.assetPath) continue;
    const item = makeElement('div', 'detail-item');
    const value = makeElement('dd', 'source-value');
    const link = makeElement('a', '', `${host} · ${source.assetPath}`);
    link.href = `${host === 'canary' ? 'https://canary.discord.com' : 'https://discord.com'}${source.assetPath}`;
    link.target = '_blank';
    link.rel = 'noreferrer';
    value.append(link);
    item.append(makeElement('dt', '', 'Source asset'), value);
    panel.append(item);
  }

  if (panel.childElementCount === 0) {
    panel.append(makeElement('div', 'detail-item detail-empty', 'Detailed metadata will be collected on the next tracker run.'));
  }
  embed.append(header);
  if (experiment.description) {
    const description = makeElement('p', 'experiment-description');
    description.append(makeElement('strong', '', 'Notes: '), document.createTextNode(experiment.description));
    embed.append(description);
  }
  embed.append(panel);
  disclosure.append(embed);
  return disclosure;
}

function populateTypeFilter() {
  const selectedType = typeFilter.value;
  const types = [...new Set(experiments.map(experiment => experiment.details.scope).filter(type => type && type !== 'Unknown'))].sort();
  typeFilter.replaceChildren(new Option('All types', 'all'));
  for (const type of types) typeFilter.add(new Option(type, type));
  typeFilter.value = types.includes(selectedType) ? selectedType : 'all';
}

function restoreUrlState() {
  const params = new URLSearchParams(window.location.search);
  searchInput.value = params.get('experiment') || params.get('q') || '';
  statusFilter.value = statusOptions.has(params.get('status')) ? params.get('status') : 'all';
  importantFilter.value = params.get('important') === '1' ? 'important' : 'all';
  hostFilter.value = hostOptions.has(params.get('host')) ? params.get('host') : 'all';
  sortFilter.value = sortOptions.has(params.get('sort')) ? params.get('sort') : defaultSort;
  const requestedType = params.get('type');
  typeFilter.value = [...typeFilter.options].some(option => option.value === requestedType) ? requestedType : 'all';
}

function syncUrlState() {
  const params = new URLSearchParams();
  const query = searchInput.value.trim();
  if (query) params.set('q', query);
  if (statusFilter.value !== 'all') params.set('status', statusFilter.value);
  if (importantFilter.value === 'important') params.set('important', '1');
  if (hostFilter.value !== 'all') params.set('host', hostFilter.value);
  if (typeFilter.value !== 'all') params.set('type', typeFilter.value);
  if (sortFilter.value !== defaultSort) params.set('sort', sortFilter.value);

  const url = new URL(window.location.href);
  url.search = params.toString();
  url.hash = '';
  window.history.replaceState(null, '', url);
}

function getSortTimestamp(experiment, field) {
  const value = field === 'first' ? experiment.firstSeen : experiment.lastSeen || experiment.firstSeen;
  const timestamp = Date.parse(value || '');
  if (Number.isFinite(timestamp)) return timestamp;
  const match = experiment.id.match(/^(\d{4})-(\d{2})-/);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, 1) : 0;
}

function render() {
  const query = searchInput.value.trim().toLowerCase();
  const selectedStatus = statusFilter.value;
  const selectedHost = hostFilter.value;
  const selectedType = typeFilter.value;
  const [sortField, sortDirection] = sortFilter.value.split('-');
  const filtered = experiments.filter(experiment => {
    const statusMatches = selectedStatus === 'all' || experiment.status.toLowerCase() === selectedStatus;
    const importanceMatches = importantFilter.value !== 'important' || experiment.important;
    const hostMatches = selectedHost === 'all' || experiment.hosts.includes(selectedHost);
    const typeMatches = selectedType === 'all' || experiment.details.scope === selectedType;
    return statusMatches && importanceMatches && hostMatches && typeMatches && (!query || experiment.searchable.includes(query));
  });
  filtered.sort((left, right) => {
    const difference = getSortTimestamp(right, sortField) - getSortTimestamp(left, sortField);
    return (sortDirection === 'oldest' ? -difference : difference) || left.id.localeCompare(right.id);
  });

  listElement.replaceChildren();
  listElement.setAttribute('aria-busy', 'false');

  if (filtered.length === 0) {
    listElement.append(makeElement('p', 'notice', 'No experiments match your search.'));
    return;
  }

  const sharedId = new URLSearchParams(window.location.search).get('experiment');
  for (const experiment of filtered) {
    const row = makeElement('article', 'experiment-row');
    row.id = `experiment-${experiment.id}`;
    const name = makeElement('div', 'experiment-name');
    const title = makeElement('div', 'experiment-title');
    title.append(makeElement('strong', '', experiment.name));
    if (experiment.important) title.append(makeElement('span', 'importance-badge', 'Important'));
    name.append(title);
    name.append(makeElement('code', '', experiment.id));

    const status = makeElement('span', `status status-${experiment.status.toLowerCase()}`, experiment.status);
    const hosts = makeElement('div', 'host-list');
    for (const host of experiment.hosts) hosts.append(makeElement('span', 'host-tag', host === 'canary' ? 'Canary' : 'Production'));
    if (experiment.hosts.length === 0) hosts.append(makeElement('span', 'date-value', '—'));

    row.append(name, status, hosts, makeElement('time', 'date-value', formatDate(experiment.firstSeen, experiment.id)));
    const details = makeExperimentDetails(experiment);
    if (sharedId === experiment.id) details.open = true;
    row.append(details);
    listElement.append(row);
  }
}

function updateResultsFromUrl() {
  restoreUrlState();
  render();
}

async function initialize() {
  try {
    const [seenIds, activeByHost, history, importantExperiments] = await Promise.all([
      loadJson('seen_experiments.json'),
      loadJson('active_experiments.json'),
      loadJson('experiment_history.json', true),
      loadJson('important_experiments.json', true)
    ]);
    experiments = buildExperiments(seenIds, activeByHost, history, importantExperiments || []);
    populateTypeFilter();
    restoreUrlState();
    render();
    const sharedId = new URLSearchParams(window.location.search).get('experiment');
    if (sharedId) {
      window.requestAnimationFrame(() => document.getElementById(`experiment-${sharedId}`)?.scrollIntoView({ block: 'center' }));
    }
  } catch (error) {
    listElement.replaceChildren(makeElement('p', 'notice error', `${error.message} Try opening the site with npm start.`));
    listElement.setAttribute('aria-busy', 'false');
  }
}

function applyFilters() {
  syncUrlState();
  render();
}

searchInput.addEventListener('input', applyFilters);
statusFilter.addEventListener('change', applyFilters);
importantFilter.addEventListener('change', applyFilters);
hostFilter.addEventListener('change', applyFilters);
typeFilter.addEventListener('change', applyFilters);
sortFilter.addEventListener('change', applyFilters);
window.addEventListener('popstate', updateResultsFromUrl);
document.querySelector('#clear-button').addEventListener('click', () => {
  searchInput.value = '';
  statusFilter.value = 'all';
  importantFilter.value = 'all';
  hostFilter.value = 'all';
  typeFilter.value = 'all';
  sortFilter.value = defaultSort;
  syncUrlState();
  render();
  searchInput.focus();
});
document.addEventListener('keydown', event => {
  if (event.key === '/' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
    event.preventDefault();
    searchInput.focus();
  }
});

document.querySelectorAll('[data-dialog-open]').forEach(button => {
  button.addEventListener('click', () => {
    document.getElementById(button.dataset.dialogOpen)?.showModal();
  });
});
document.querySelectorAll('[data-dialog-close]').forEach(button => {
  button.addEventListener('click', () => button.closest('dialog')?.close());
});
document.querySelectorAll('.info-dialog').forEach(dialog => {
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
});

initialize();