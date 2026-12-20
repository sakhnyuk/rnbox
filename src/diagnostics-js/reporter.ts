import { relative, resolve } from 'node:path';
import { sourceFrameSchema, type MetroSignal, type SourceFrame } from '../diagnostics-protocol.js';

export function projectFrame(root: string, path: string, line: number, column?: number): SourceFrame | undefined {
  if (!path || path.length > 4096) return;
  const file = relative(root, resolve(root, path));
  if (file.split('/').includes('node_modules')) return;
  return sourceFrameSchema.safeParse({file, line, ...(column === undefined ? {} : {column})}).data;
}

function failure(root: string, error: any): MetroSignal {
  if (error?.type === 'TransformError') {
    const frame = projectFrame(root, error.filename, error.lineNumber,
      Number.isInteger(error.column) ? error.column + 1 : undefined);
    return {source: 'babel', code: 'BABEL_TRANSFORM', stage: 'transform', ...(frame && {frames: [frame]})};
  }
  if (['UnableToResolveError', 'AmbiguousModuleResolutionError', 'NotFoundError'].includes(error?.type)) {
    return {source: 'metro', code: 'MODULE_RESOLUTION', stage: 'resolve'};
  }
  return {source: 'metro', code: 'METRO_BUILD', stage: 'bundle'};
}

// Metro emits bundle_build_failed immediately followed by bundling_error.
// HMR emits only the latter. Neither carries a trustworthy session address.
export function reporter(root: string, original: any, emit: (event: MetroSignal) => void) {
  const builds = new Set<string>();
  return {
    update(event: any) {
      try {
        const { type, buildID, bundleDetails } = event;
        if (type === 'bundling_error') emit(failure(root, event.error));
        if (type === 'hmr_client_error') emit({source: 'hmr', code: 'HMR_ERROR', stage: 'hmr'});
        if (type === 'bundle_build_started' && !event.isPrefetch && bundleDetails.bundleType === 'bundle'
            && resolve(root, bundleDetails.entryFile) === resolve(root, 'index.js') && builds.size < 64) {
          builds.add(buildID);
        }
        if (type === 'bundle_build_failed') builds.delete(buildID);
        if (type === 'bundle_build_done' && builds.delete(buildID)) {
          emit({source: 'metro', code: 'METRO_BUILD_OK', stage: 'bundle'});
        }
      } catch { /* A nonstandard reporter event must not affect Metro. */ }
      return original?.update(event);
    },
  };
}
