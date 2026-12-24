import { createHash } from 'node:crypto';
import { posix } from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

function patterns(markers) {
  requireEvidence(Array.isArray(markers) && markers.length > 0 &&
    markers.every(value => typeof value === 'string' && value.trim()), 'Missing marker profile');
  return markers.map(value => [Buffer.from(value), Buffer.from(value, 'utf16le')]);
}

function matches(bytes, pattern) {
  return pattern.some(encoded => bytes.includes(encoded));
}

function category(platform, name, bytes) {
  if (platform === 'android') {
    if (name === 'AndroidManifest.xml') return 'manifest';
    if (/^classes\d*\.dex$/.test(name) && bytes.subarray(0, 4).toString() === 'dex\n') return 'dex';
    if (/^lib\/[^/]+\/[^/]+\.so$/.test(name) && bytes.subarray(0, 4).toString() === '\x7fELF') return 'library';
    if (/^assets\/.+\.bundle$/.test(name)) return 'bundle';
  } else {
    if (name === 'Info.plist') return 'plist';
    if (/^[^/]+\.jsbundle$/.test(name)) return 'bundle';
    if (!name.includes('/') && ['cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf'].includes(bytes.subarray(0, 4).toString('hex'))) {
      return name.endsWith('.dylib') ? 'dylib' : 'executable';
    }
  }
  return 'other';
}

// The caller supplies decompressed entries, including resources and signing files.
// Hash names too, so a canary embedded in a path never appears in diagnostics.
export function scanProduct(entries, { platform, debug = false, nativeMarkers, forbidden }) {
  requireEvidence(['ios', 'android'].includes(platform), 'Unknown platform');
  const required = patterns(nativeMarkers);
  const excluded = [...required, ...patterns(forbidden)];
  const hits = new Set();
  const categories = new Set();
  const files = new Map();
  for (const [name, bytes] of entries) {
    requireEvidence(typeof name === 'string' && name && !name.includes('\\') && !posix.isAbsolute(name) &&
      !name.split('/').some(part => !part || part === '.' || part === '..') && Buffer.isBuffer(bytes), 'Invalid product entry');
    const key = digest(name);
    requireEvidence(!files.has(key), 'Duplicate product entry');
    const type = category(platform, name, bytes);
    if (bytes.length) categories.add(type);
    files.set(key, digest(bytes));
    if (debug) {
      if (['dex', 'executable', 'library', 'dylib'].includes(type)) {
        required.forEach((pattern, index) => {
          if (matches(bytes, pattern)) hits.add(index);
        });
      }
    } else if (excluded.some(pattern => matches(bytes, pattern) || matches(Buffer.from(name), pattern))) {
      throw new Error('Unexpected Release marker in ' + type + ' ' + key);
    }
  }
  const expected = platform === 'android' ? ['manifest', 'dex', 'library'] : ['plist', 'executable'];
  if (!debug) expected.push('bundle');
  for (const type of expected) requireEvidence(categories.has(type), 'Missing product component ' + type);
  if (debug) requireEvidence(hits.size === required.length, 'Missing native Debug control');
  return { files, hash: digest(JSON.stringify([...files].sort())) };
}

export function compareProducts(baseline, release) {
  requireEvidence(baseline?.files?.size && release?.files?.size, 'Missing product inventory');
  const changed = [];
  for (const key of new Set([...baseline.files.keys(), ...release.files.keys()])) {
    if (baseline.files.get(key) !== release.files.get(key)) changed.push(key);
  }
  requireEvidence(!changed.length, 'Release payload differences ' + changed.length + ' at ' + changed.slice(0, 8).join(', '));
}

function inspect(bytes, markers, excluded, debug, kind) {
  requireEvidence(Buffer.isBuffer(bytes) && bytes.length, 'Missing ' + kind);
  if (debug) {
    requireEvidence(markers.every(pattern => matches(bytes, pattern)), 'Missing Debug control in ' + kind);
  } else {
    requireEvidence(!excluded.some(pattern => matches(bytes, pattern)), 'Unexpected Release marker in ' + kind);
  }
  return digest(bytes);
}

// Each sample must come from a successful fresh build at the same app path.
// The graph is the normalized module list. Registration is the effective compiler
// or linker input, which can differ from the shared autolinking output.
export function checkRelease(expected, samples, startup, profile) {
  const { run, platform } = expected;
  requireEvidence(typeof run === 'string' && run.trim() && ['ios', 'android'].includes(platform), 'Missing run identity');
  const native = patterns(profile.nativeMarkers);
  const registration = patterns(profile.registrationMarkers);
  const graph = patterns(profile.graphMarkers);
  const excluded = [...native, ...registration, ...graph, ...patterns(profile.forbidden)];
  const reports = {};
  const receipts = new Set();
  let previous = 0;
  for (const phase of ['baseline', 'debug', 'release', 'repeat']) {
    const sample = samples?.[phase];
    const debug = phase === 'debug' || phase === 'repeat';
    requireEvidence(sample?.run === run && sample.platform === platform && sample.phase === phase &&
      sample.success === true && typeof sample.receipt === 'string' && sample.receipt.trim() &&
      !receipts.has(sample.receipt), 'Missing or stale build evidence for ' + phase);
    requireEvidence(Number.isSafeInteger(sample.started) && Number.isSafeInteger(sample.finished) &&
      sample.started > 0 && sample.started >= previous && sample.finished >= sample.started, 'Invalid build order for ' + phase);
    previous = sample.finished;
    receipts.add(sample.receipt);
    requireEvidence(sample.entries?.[Symbol.iterator], 'Missing product entries');
    const product = scanProduct(sample.entries, { ...profile, platform, debug,
      forbidden: [...profile.forbidden, ...profile.graphMarkers, ...profile.registrationMarkers] });
    reports[phase] = { product,
      graph: inspect(sample.graph, graph, excluded, debug, 'module graph'),
      registration: inspect(sample.registration, registration, excluded, debug, 'registration') };
  }
  const { baseline, release } = reports;
  compareProducts(baseline.product, release.product);
  for (const field of ['graph', 'registration']) {
    requireEvidence(baseline[field] === release[field], 'Release difference in ' + field);
  }
  for (const mode of ['control', 'canary', 'offline']) {
    const observation = startup?.[mode];
    const phase = mode === 'control' ? 'debug' : 'release';
    const attempts = observation?.attempts;
    const observed = mode === 'control'
      ? Number.isSafeInteger(attempts) && attempts > 0
      : observation?.metro === false && attempts === (mode === 'offline' ? null : 0);
    requireEvidence(observed && observation?.run === run && observation.platform === platform && observation.mode === mode &&
      observation.receipt === samples[phase].receipt && observation.product === reports[phase].product.hash &&
      observation.rendered === true && observation.listener === (mode !== 'offline'),
      'Invalid startup evidence for ' + mode);
  }
  return { files: release.product.files.size, hash: release.product.hash };
}
