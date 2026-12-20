import type { EnvironmentIssue } from './diagnostics.js';
import type { ExpoConfig } from './expo/profile.js';
import type { Platform } from '../protocol.js';

export type Check = { name: string; ok: true; value: string }
  | { name: string; ok: false; reason: string; issue?: EnvironmentIssue };
export type Inputs = Record<string, string>;

export type HostMode = 'managed' | 'injected';
export type HostRequest = 'auto' | HostMode;
export type HostSupport = { ok: true } | { ok: false; issue: EnvironmentIssue };
export type HostAnalysis = Record<HostMode, HostSupport>;
export interface HostSelection {
  requested: HostRequest;
  selected: HostMode | null;
  reason: 'standard' | 'native-required' | 'explicit' | 'unsupported' | 'invalid-project';
  candidates: HostAnalysis;
}

/** Package paths are relative to project.root, or hostDir after staging. */
export interface NativeModule {
  version: string;
  root: string;
  /** Required native packages on this target, by npm name. */
  requires: string[];
  /** Codegen library name, independent of Android libraryName. */
  codegen: string | null;
  android?: {
    sourceDir: string;
    packageImportPath?: string;
    packageInstance?: string;
    libraryName?: string;
    cmakeListsPath?: string;
    isPureCxxDependency?: boolean;
  };
  ios?: { podspecPath: string };
}
export type NativeModules = Record<string, NativeModule>;

export interface ExpoProfile {
  config: ExpoConfig;
  /** Native packages owned by Expo autolinking, distinct from RN Codegen. */
  packages: Inputs;
  roots: Inputs;
  pods: Record<string, { npm: string; dir: string }>;
  /** Ordinary development build infrastructure replaced by the host launcher. */
  excluded: Inputs;
}

export interface Project {
  expo?: ExpoProfile;
  root: string;
  platform: Platform;
  componentName: string;
  /** Autolinked packages for this target, with their installed versions. */
  modules: Inputs;
  native: NativeModules;
  features: { screens: boolean; safeArea: boolean; asyncStorage: boolean };
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  sensitive?: boolean;
  /** UTF-8 stdin, never forwarded through args or environment. */
  input?: string;
  signal?: AbortSignal;
}

export type Run = (file: string, args: readonly string[], options?: RunOptions) =>
  Promise<{ stdout: string; stderr: string }>;

export interface Context {
  /** Unset during analysis. Legacy direct adapter calls default to managed. */
  host?: HostMode;
  project: Project;
  /** Read-only host/ in the RNBox installation. */
  templateDir: string;
  env: NodeJS.ProcessEnv;
  /** Inherits env and signal. A failed command rejects. */
  run: Run;
  signal?: AbortSignal;
}

export interface BuildContext extends Context {
  key: string;
  /** Private staged host with package.json, node_modules and the platform template or native project copy. */
  hostDir: string;
  workDir: string;
  outDir: string;
}

export interface Artifact {
  /** Relative to outDir, including the .apk or .app name. */
  relativePath: string;
  appId: string;
}

export interface InstallContext extends Context {
  device: string;
  /** Absolute path in the verified cache entry. */
  artifact: string;
  /** Secret. Never include in diagnostics or build inputs. */
  connectUrl: string;
}

export type ProbeContext = Pick<Context, 'env' | 'run' | 'signal'>;

export interface PlatformAdapter {
  /** Bump when adapter logic changes the generated artifact. */
  adapterVersion?: string;
  /** Read-only structural checks for both modes, independent of device availability. */
  analyze?(ctx: Context): Promise<HostAnalysis>;
  /** Independent of project files. Successful checks include {name:'device',ok:true,value:canonicalId}. */
  preflight?(ctx: ProbeContext, requested?: string): Promise<Check[]>;
  /** Read-only check for this exact device after losing the host. */
  probeDevice?(ctx: ProbeContext, device: string): Promise<Check>;
  platform: Platform;
  doctor(ctx: Context, device?: string): Promise<Check[]>;
  selectDevice(ctx: Context, device?: string): Promise<string>;
  fingerprint(ctx: Context): Promise<Inputs>;
  build(ctx: BuildContext): Promise<Artifact>;
  installAndConnect(ctx: InstallContext): Promise<void>;
}
