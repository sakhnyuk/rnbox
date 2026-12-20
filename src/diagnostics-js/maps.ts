import { randomBytes } from 'node:crypto';
import { SourceMap } from 'node:module';
import { join } from 'node:path';
import type { JSSignal, SourceFrame } from '../diagnostics-protocol.js';
import { projectFrame } from './reporter.js';

interface Part { file: string; offset: number; lines: number; mappings: string }
interface Snapshot { parts: Part[]; size: number }

// Only project-relative metadata and encoded positions survive serialization.
// Never look up the latest graph by URL: two live runtimes can run different code.
export class VersionedMaps {
  private readonly versions = new Map<string, Snapshot>();
  private size = 0;

  remember(id: string, parts: Part[]) {
    if (!parts.length || this.versions.has(id)) return;
    const size = parts.reduce((n, p) => n + p.file.length * 2 + p.mappings.length + 128, 0);
    if (size > 4 * 1024 * 1024) return;
    this.versions.set(id, {parts, size});
    this.size += size;
    while (this.versions.size > 128 || this.size > 16 * 1024 * 1024) {
      const oldest = this.versions.keys().next().value!;
      this.size -= this.versions.get(oldest)!.size;
      this.versions.delete(oldest);
    }
  }

  lookup(event: JSSignal): SourceFrame[] {
    if (!('bundleId' in event) || !event.bundleId || !event.frames) return [];
    const snapshot = this.versions.get(event.bundleId);
    if (!snapshot) return [];
    const decoded = new Map<Part, SourceMap>();
    const result: SourceFrame[] = [];
    for (const {line, column} of event.frames) {
      const part = snapshot.parts.find(p => line > p.offset && line <= p.offset + p.lines);
      if (!part) continue;
      const local = line - part.offset - 1;
      const map = decoded.get(part) ?? new SourceMap({
        version: 3, file: '', sourceRoot: '', sources: [part.file], sourcesContent: [], names: [], mappings: part.mappings,
      });
      decoded.set(part, map);
      const entry = map.findEntry(local, column);
      if ('originalLine' in entry && entry.generatedLine === local && Number.isInteger(entry.originalLine)) {
        result.push({file: part.file, line: entry.originalLine + 1, column: entry.originalColumn + 1});
      }
    }
    return result;
  }
}

// These hooks follow the pinned Metro 0.87 serializer. A custom serializer
// may reorder modules, so leave it intact and do not guess its offsets.
export function captureMaps(config: any, load: NodeJS.Require, maps: VersionedMaps, built: () => void) {
  if (!config.serializer || config.serializer.customSerializer) return;
  const base = load('metro/private/DeltaBundler/Serializers/baseJSBundle').default;
  const stringify = load('metro/private/lib/bundleToString').default;
  const countLines = load('metro/private/lib/countLines').default;
  const {vlqMapFromTuples} = load('metro-source-map');
  const root = config.projectRoot;
  const entry = join(root, 'index.js');
  function part(mod: any, offset: number): Part | undefined {
    const file = projectFrame(root, mod.path, 1)?.file;
    if (!file) return;
    const data = mod.output.find((o: any) => o.type === 'js/module')?.data;
    if (!data?.map) return;
    const encoded = Array.isArray(data.map) ? vlqMapFromTuples(data.map) : data.map;
    if (typeof encoded.mappings !== 'string' || !encoded.mappings || encoded.mappings.length > 1024 * 1024) return;
    return {file, offset, lines: data.lineCount, mappings: encoded.mappings};
  }
  function serialize(path: string, pre: unknown[], graph: any, options: any) {
    const bundle = base(path, pre, graph, options);
    if (path === entry && options.dev && options.runModule && !options.modulesOnly) {
      const id = randomBytes(8).toString('hex');
      try {
        const modules = new Map<number, any>();
        for (const mod of graph.dependencies.values()) modules.set(options.createModuleId(mod.path), mod);
        const parts: Part[] = [];
        let offset = bundle.pre ? countLines(bundle.pre) : 0;
        for (const [key, code] of bundle.modules.slice().sort((a: number[], b: number[]) => a[0]! - b[0]!)) {
          if (!code) continue;
          const source = part(modules.get(key), offset);
          if (source) parts.push(source);
          offset += countLines(code);
        }
        maps.remember(id, parts);
        // The postlude runs before setup-env, after all mapped module bodies.
        bundle.post = 'globalThis.__RNBoxBundleId="' + id + '";' + bundle.post;
      } catch { /* Missing positions cannot invalidate an otherwise valid bundle. */ }
    }
    return stringify(bundle).code;
  }
  config.serializer = {...config.serializer, customSerializer: serialize};

  // HMR serializes a delta, bypassing customSerializer. Only updateGraph's
  // result has both the new revision and its exact set of updated modules.
  return (server: any) => {
    const bundler = server.getBundler();
    const moduleId = server.getCreateModuleId();
    const update = bundler.updateGraph;
    bundler.updateGraph = async function (...args: unknown[]) {
      const result = await update.apply(this, args);
      try {
        const {revision, delta} = result;
        if (revision.graph.entryPoints.has(entry) && !delta.reset && (delta.added.size || delta.modified.size)) {
          for (const group of [delta.added, delta.modified]) {
            for (const mod of group.values()) {
              const source = part(mod, 0);
              if (!source) continue;
              const key = moduleId(mod.path);
              if (Number.isInteger(key) && key >= 0 && key <= 0xffffffff) {
                maps.remember(revision.id + key.toString(16).padStart(8, '0'), [source]);
              }
            }
          }
          built();
        }
      } catch { /* Never fail HMR on unavailable maps. */ }
      return result;
    };
  };
}
