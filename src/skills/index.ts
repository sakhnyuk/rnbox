import { createHash } from 'node:crypto';
import { installation, resource } from './installation.js';
import {
  catalogSchema, ids, owner, providerSchema, topicSchema,
  type Failure, type InstalledPackages, type Provider, type SkillPackage, type Topic, type TopicId,
} from './schema.js';

export { readInstalledPackages } from './installation.js';
export type { InstalledPackage, InstalledPackages, SkillPackage } from './schema.js';

const help = `rnbox skills [${ids.join('|')}] [--json] [--help]
Omit the topic to list the local catalog. Specify a topic to read its Markdown.
Check app capabilities with rnbox status --json before taking action.
Use rnbox skills meta --help to manage the project guide.`;

const failures: Record<Failure, [string, string]> = {
  PACKAGE_MISSING: ['Package not installed.', 'Install the package alongside rnbox in the trusted installation.'],
  PACKAGE_INVALID: ['Package is corrupt.', 'Check package.json and the package build, then retry the request.'],
  PACKAGE_CONFLICT: ['Detected multiple copies of the package or its dependency.', 'Align versions and use a single shared installation.'],
  SKILLS_INCOMPATIBLE: ['Could not read the topic catalog.', 'Check whether this package supports catalog format version 1.'],
  TOPIC_UNAVAILABLE: ['Topic text unavailable.', 'Check the archive contents and restore the Markdown from a trusted installation.'],
};

function reader({ selected, roots }: ReturnType<typeof installation>) {
  const descriptors = new Map<SkillPackage, Provider>();
  return (id: TopicId): { topic: Topic; markdown?: string } => {
    const name = owner[id];
    const pkg = selected[name];
    function unavailable(code: Failure) {
      const [message, hint] = failures[code];
      return { topic: { id, package: name, state: 'unavailable' as const, code, message, hint,
        ...(pkg.state === 'installed' && { version: pkg.version }) } };
    }
    if (pkg.state !== 'installed') return unavailable(pkg.state === 'missing' ? 'PACKAGE_MISSING'
      : pkg.state === 'conflict' ? 'PACKAGE_CONFLICT' : 'PACKAGE_INVALID');
    const dir = roots.get(name)!;
    let description = descriptors.get(name);
    if (!description) {
      try {
        description = providerSchema(name).parse(JSON.parse(resource(dir)));
        descriptors.set(name, description);
      } catch {
        return unavailable('SKILLS_INCOMPATIBLE');
      }
    }
    const info = description.topics.find(t => t.id === id);
    if (!info) return unavailable('SKILLS_INCOMPATIBLE');
    try {
      const markdown = resource(dir, id);
      if (!markdown.trim() || markdown.includes('\0')) return unavailable('TOPIC_UNAVAILABLE');
      const revision = createHash('sha256').update(markdown).digest('hex');
      return { topic: { ...info, state: 'available', package: name, version: pkg.version, revision }, markdown };
    } catch {
      return unavailable('TOPIC_UNAVAILABLE');
    }
  };
}

type Options = { updates?: (installed: InstalledPackages) => unknown | Promise<unknown> };

export async function runSkills(args: string[], options: Options, root?: string) {
  const json = args.includes('--json');
  function output(result: unknown, text: string) {
    return { code: 0, stdout: json ? JSON.stringify({ ok: true, op: 'skills', result }) + '\n' : text, stderr: '' };
  }
  function error(code: string, message: string, hint: string, status = 1, name?: SkillPackage) {
    const detail = { code, message, hint, ...(name && { package: name }), ...(code === 'UNKNOWN_TOPIC' && { allowed: ids }) };
    return json ? { code: status, stdout: JSON.stringify({ ok: false, op: 'skills', error: detail }) + '\n', stderr: '' }
      : { code: status, stdout: '', stderr: (name ? name + ' — ' : '') + message + ' ' + hint + '\n' };
  }
  const positional = args.filter(a => !['--json', '--help', '-h'].includes(a));
  if (positional.length > 1 || positional[0]?.startsWith('-') ||
      args.length !== positional.length + Number(json) + Number(args.includes('--help') || args.includes('-h'))) {
    return error('SKILLS_USAGE', 'Invalid arguments.', help, 2);
  }
  const id = ids.find(topic => topic === positional[0]);
  if (positional.length && !id) return error('UNKNOWN_TOPIC', 'Unknown topic.', 'Available topics — ' + ids.join(', '), 2);
  if (args.includes('--help') || args.includes('-h')) return output({ help }, help + '\n');

  const local = installation(root);
  const pkg = local.selected.rnbox;
  if (pkg.state !== 'installed') return error('PACKAGE_INVALID', ...failures.PACKAGE_INVALID, 1, 'rnbox');
  const cli = { version: pkg.version, buildId: pkg.buildId };
  const read = reader(local);
  if (id) {
    const { topic, markdown } = read(id);
    if (topic.state === 'unavailable') return error(topic.code, topic.message, topic.hint, 1, topic.package);
    const result = topicSchema.parse({ schemaVersion: 1, cli, topic, markdown });
    return output(result, result.markdown);
  }

  const topics = ids.map(key => read(key).topic);
  let updates: unknown = { state: 'unconfigured', items: [] };
  if (options.updates) {
    try {
      updates = await options.updates(local.selected);
    } catch {
      updates = { state: 'unknown', items: [] };
    }
  }
  const result = catalogSchema.parse({ schemaVersion: 1, cli, topics, updates });
  return output(result, topics.map(t => {
    const label = t.id + ' (' + t.package + (t.version ? '@' + t.version : '') + ')';
    return label + ' — ' + (t.state === 'available' ? t.summary : t.message + ' ' + t.hint);
  }).join('\n') + '\n');
}

export async function skillsCommand(args: string[], options: Options = {}): Promise<number> {
  const result = await runSkills(args, options);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.code;
}
