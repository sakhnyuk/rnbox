'use strict';

const { randomUUID } = require('node:crypto');
const { realpathSync } = require('node:fs');
const { createRequire } = require('node:module');
const { basename, relative, sep } = require('node:path');
const { client } = require('./embedded-transform.cjs');

function metroRequire(app) {
  try { return createRequire(app.resolve('metro')); }
  catch {
    const rn = createRequire(app.resolve('@react-native/metro-config'));
    return createRequire(createRequire(rn.resolve('metro-config')).resolve('metro'));
  }
}

exports.metroRequire = metroRequire;

function standard(load, args) {
  const base = load('metro/private/DeltaBundler/Serializers/baseJSBundle').default;
  const stringify = load('metro/private/lib/bundleToString').default;
  return stringify(base(...args)).code;
}

exports.serialize = (config, app) => async function (entry, pre, graph, options) {
  const active = options.dev && client(graph.transformOptions) && options.runModule && !options.modulesOnly;
  if (active) {
    const setup = [...graph.dependencies.keys()].filter(path => path.endsWith('/react-native/src/setup-env.js'));
    if (setup.length === 1 && graph.dependencies.has(entry) &&
        graph.dependencies.has(require.resolve('./embedded-bootstrap.cjs'))) {
      // Run the graph's own setup before any user pre-main side effects.
      options = { ...options, runBeforeMainModule: [setup[0], ...options.runBeforeMainModule.filter(p => p !== setup[0])] };
    } else {
      console.warn('RNBox startup unavailable. Check the native entry and React Native setup module.');
    }
  }
  const args = [entry, pre, graph, options];
  const result = config.serializer?.customSerializer
    ? await config.serializer.customSerializer.apply(this, args) : standard(metroRequire(app), args);
  if (!active) return result;
  const code = typeof result === 'string' ? result : result?.code;
  if (typeof code !== 'string') return result;
  try {
    const mapped = embed(code, graph, options, () => {
      try { return createRequire(config.transformerPath)('@expo/metro/metro-source-map'); }
      catch { return metroRequire(app)('metro-source-map'); }
    }, config.resolver);
    if (mapped !== code) return typeof result === 'string' ? mapped : { ...result, code: mapped };
  } catch { /* An unsupported layout or mapping cannot break the app. */ }
  return result;
};

function sourceFile(path, sources, assets) {
  const name = basename(path);
  let source = /\.[cm]?[jt]sx?$/.test(name);
  // Metro recognizes compound asset extensions, even on a source suffix.
  for (let dot = name.indexOf('.'); dot !== -1; dot = name.indexOf('.', dot + 1)) {
    const ext = name.slice(dot + 1);
    if (assets.has(ext)) return false;
    if (sources.has(ext)) source = true;
  }
  return source;
}

// Only map unchanged module factories in the final output. Metro appends the
// module ID and dependencies at the last closing parenthesis of each define.
function embed(code, graph, options, maps, resolver = {}) {
  const url = options.sourceUrl;
  if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/.test(url) || url.length > 4096 || code.length > 64 * 1024 * 1024) return code;
  const marker = /(["'])RNBOX_EMBEDDED_LOCATIONS_V6\1/g;
  const hit = marker.exec(code);
  if (!hit || marker.test(code)) return code;
  const root = realpathSync(options.projectRoot);
  const sources = new Set(resolver.sourceExts);
  const assets = new Set([...(resolver.assetExts ?? []), 'json', 'css', 'sass', 'scss']);
  const define = (options.globalPrefix ?? '') + '__d(function';
  const candidates = new Map();
  let checked = 0;
  for (const mod of graph.dependencies.values()) {
    if (mod.path.includes('/node_modules/') || !sourceFile(mod.path, sources, assets)) continue;
    if (++checked > 4096) break;
    let file;
    try {
      if (realpathSync(mod.path) !== mod.path) continue;
      file = relative(root, mod.path).split(sep).join('/');
    } catch { continue; }
    if (!file || file.length > 512 || /^(?:\/|\w+:)|(?:^|\/)(?:\.\.|node_modules|\.rnbox)(?:\/|$)|[\\?#\x00-\x1f\x7f]/.test(file)) continue;
    const js = mod.output.filter(o => o.type.startsWith('js/'));
    if (js.length !== 1 || js[0].type !== 'js/module') continue;
    const data = js[0].data;
    if (data?.css || typeof data?.code !== 'string' || data.code.length > 4 * 1024 * 1024 ||
        !data.code.startsWith(define) || !/^\s*\(/.test(data.code.slice(define.length))) continue;
    const end = data.code.lastIndexOf(')');
    if (end < 1) continue;
    const id = JSON.stringify(options.createModuleId(mod.path));
    if (candidates.has(id)) return code;
    candidates.set(id, { data, file, end, at: -1 });
  }
  // Index module boundaries once. Searching a full bundle for each file would
  // make large apps pay for the size of their dependency graph repeatedly.
  for (const match of code.matchAll(/\},("(?:[^"\\]|\\.)*"|\d+),/g)) {
    const candidate = candidates.get(match[1]);
    if (!candidate) continue;
    const at = match.index + 1 - candidate.end;
    if (at < 0 || (at && code[at - 1] !== '\n')) continue;
    if (!code.startsWith(candidate.data.code.slice(0, candidate.end), at)) continue;
    if (candidate.at !== -1) return code;
    candidate.at = at;
  }
  const modules = [...candidates.values()].filter(mod => mod.at !== -1);
  const files = [], ranges = [], lines = Object.create(null);
  let cursor = 0, offset = 0, remaining = 32000;
  const newline = /\r\n|[\r\n\u2028\u2029]/g;
  // Budget whole generated lines. Dropping individual columns would falsely
  // attribute the missing span to the preceding mapping on the same line.
  let left = modules.length;
  for (const { at, data, file } of modules.sort((a, b) => a.at - b.at)) {
    offset += code.slice(cursor, at).match(newline)?.length ?? 0;
    cursor = at;
    const widths = data.code.split(newline);
    if (widths.length !== data.lineCount) return code;
    ranges.push([offset + 1, offset + data.lineCount]);
    let budget = Math.floor(remaining / left--);
    let tuples = data.map;
    // Keep the range so a missing direct map cannot promote its caller.
    if (!tuples) continue;
    if (!Array.isArray(tuples)) {
      // Metro's per-module VLQ map has no independent source list.
      if (tuples.sources || !Array.isArray(tuples.names) || typeof tuples.mappings !== 'string' ||
          !tuples.mappings || tuples.mappings.length > 1024 * 1024) continue;
      const sm = maps();
      tuples = sm.toBabelSegments({ version: 3, sources: [''], names: tuples.names, mappings: tuples.mappings })
        .map(sm.toSegmentTuple);
    }
    const index = files.length;
    for (let i = 0; i < tuples.length && budget > 0;) {
      const line = tuples[i][0];
      const columns = [];
      do {
        const [, col, original, char] = tuples[i++];
        if (!Number.isSafeInteger(col) || col < 0 || col < columns.at(-1)?.[0]) return code;
        if (original === undefined) columns.push([col]);
        else if (Number.isSafeInteger(original) && original > 0 && Number.isSafeInteger(char) && char >= 0)
          columns.push([col, index, original, char + 1]);
        else return code;
        if (columns.length > budget) break;
      } while (tuples[i]?.[0] === line);
      if (columns.length > budget) break;
      if (!Number.isSafeInteger(line) || line < 1 || line > data.lineCount || lines[offset + line]) return code;
      lines[offset + line] = [widths[line - 1].length, columns];
      remaining -= columns.length;
      budget -= columns.length;
      if (index === files.length) files.push(file);
    }
  }
  if (!files.length) return code;
  const table = JSON.stringify({ revision: randomUUID(), url, files, ranges, lines }).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  if (Buffer.byteLength(table) > 1024 * 1024) return code;
  return code.slice(0, hit.index) + table + code.slice(hit.index + hit[0].length);
}
exports.embed = embed;
