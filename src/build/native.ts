import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { inside } from './files.js';
import type { Platform } from '../protocol.js';
import type { NativeModule, NativeModules } from './types.js';

const text = z.string().min(1);
const android = z.object({
  sourceDir: text, packageImportPath: text.nullish(), packageInstance: text.nullish(),
  libraryName: text.nullish(), cmakeListsPath: text.nullish(),
  cxxModuleCMakeListsPath: text.nullish(), isPureCxxDependency: z.boolean().optional(),
});
const ios = z.object({ podspecPath: text });

/** Project and private host use the same relative layout, including generated CMake paths. */
export function nativeModule(root: string, dir: string, platform: Platform, config: unknown,
  version: string, codegenConfig: unknown, requires: string[]): NativeModule {
  function path(value: string) {
    if (!isAbsolute(value) || value.includes('\0') || !inside(dir, value)) throw new Error('Path outside the native package');
    return relative(root, value);
  }
  const spec = codegenConfig == null ? null : z.object({
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), jsSrcsDir: text.optional(), outputDir: z.undefined().optional(),
  }).parse(codegenConfig);
  if (spec?.jsSrcsDir) {
    if (isAbsolute(spec.jsSrcsDir)) throw new Error('Absolute Codegen path');
    path(resolve(dir, spec.jsSrcsDir));
  }
  const codegen = spec?.name ?? null;
  const base = { version, root: path(dir), requires, codegen };
  if (platform === 'ios') return { ...base, ios: { podspecPath: path(ios.parse(config).podspecPath) } };
  const target = android.parse(config);
  if (target.cxxModuleCMakeListsPath) path(target.cxxModuleCMakeListsPath);
  const { sourceDir, packageImportPath, packageInstance, libraryName, cmakeListsPath, isPureCxxDependency } = target;
  return { ...base, android: {
    sourceDir: path(sourceDir),
    ...(packageImportPath && { packageImportPath }), ...(packageInstance && { packageInstance }),
    ...(libraryName && { libraryName }), ...(cmakeListsPath && { cmakeListsPath: path(cmakeListsPath) }),
    ...(isPureCxxDependency !== undefined && { isPureCxxDependency }),
  } };
}

export function nativeSummary(native: NativeModules) {
  return Object.fromEntries(Object.entries(native).map(([name, { version, requires, codegen }]) =>
    [name, { version, requires, codegen }]));
}
