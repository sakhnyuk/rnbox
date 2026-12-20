import type { Operation } from '@rnbox/client';
import { valid, validRange } from 'semver';
import { z } from 'zod';

export const packages = ['rnbox', '@rnbox/client', '@rnbox/test', '@rnbox/performance'] as const;
export type SkillPackage = typeof packages[number];
export const ids = ['install', 'debug', 'e2e', 'performance', 'sessions', 'visual', 'network'] as const;
export type TopicId = typeof ids[number];
export const owner: Record<TopicId, SkillPackage> = {
  install: 'rnbox', debug: '@rnbox/client', e2e: '@rnbox/test',
  performance: '@rnbox/performance', sessions: 'rnbox', visual: 'rnbox', network: '@rnbox/client',
};

export type InstalledPackage =
  | { state: 'installed'; version: string; buildId: string; clientRange?: string }
  | { state: 'missing' | 'invalid' | 'conflict' };
export type InstalledPackages = Readonly<Record<SkillPackage, InstalledPackage>>;

export const version = z.string().max(256).regex(/^\d[0-9A-Za-z.+-]*$/).refine(v => valid(v) !== null);
export const clientRange = z.string().min(1).max(256).regex(/^[ -~]+$/)
  .refine(v => v.trim().length > 0 && validRange(v) !== null);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const unique = (values: string[]) => new Set(values).size === values.length;
// These are wire operations. Reading a catalog must not load an SDK's JavaScript.
const operations = ['inspect', 'press', 'fill', 'owners', 'react', 'network', 'logs', 'errors', 'profile'] as const satisfies readonly Operation[];
const capabilities = z.array(z.enum(operations)).max(operations.length).refine(unique);
const description = z.strictObject({
  id: z.enum(ids),
  summary: z.string().min(1).max(240).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).refine(s => s === s.trim()),
  modes: z.array(z.enum(['embedded', 'hosted'])).min(1).max(2).refine(unique),
  requires: capabilities,
  optional: capabilities,
}).refine(t => t.requires.every(op => !t.optional.includes(op)));

export function providerSchema(name: SkillPackage) {
  const expected = ids.filter(id => owner[id] === name);
  return z.strictObject({
    schemaVersion: z.literal(1),
    topics: z.array(description).max(expected.length).refine(topics => {
      // Clients predating the inspector supplied exactly one debug topic.
      if (name === '@rnbox/client' && topics.length === 1) return topics[0]!.id === 'debug';
      return expected.every(id => topics.some(t => t.id === id));
    }),
  });
}

export type Provider = z.infer<ReturnType<typeof providerSchema>>;
const available = description.safeExtend({
  package: z.enum(packages), version, revision: digest, state: z.literal('available'),
}).refine(t => owner[t.id] === t.package);
const unavailable = z.strictObject({
  id: z.enum(ids), package: z.enum(packages), version: version.optional(), state: z.literal('unavailable'),
  code: z.enum(['PACKAGE_MISSING', 'PACKAGE_INVALID', 'PACKAGE_CONFLICT', 'SKILLS_INCOMPATIBLE', 'TOPIC_UNAVAILABLE']),
  message: z.string().min(1).max(240), hint: z.string().min(1).max(240),
}).refine(t => owner[t.id] === t.package);
export type Failure = z.infer<typeof unavailable>['code'];
export type Topic = z.infer<typeof available> | z.infer<typeof unavailable>;
const header = { schemaVersion: z.literal(1), cli: z.strictObject({ version, buildId: digest }) };

export const catalogSchema = z.strictObject({
  ...header,
  topics: z.array(z.union([available, unavailable])).length(ids.length)
    .refine(topics => topics.every((t, i) => t.id === ids[i])),
  updates: z.unknown(), // Validated by the updates module.
});
export const topicSchema = z.strictObject({
  ...header, topic: available, markdown: z.string().min(1).max(256 * 1024),
});
