// The caller supplies the connected client and the exact Relay source used for this build.
import { readFileSync } from 'node:fs';
import type { AppClient, Timeout } from '@rnbox/client';
import { createTest, TestFailure } from '@rnbox/test';

const title = { testID: 'title' };
const discard = { testID: 'discard' };
const list = [{ testID: 'create' }, { ...title, absent: true }, { ...discard, absent: true }] as const;

export async function exerciseDraft(app: AppClient, value: string,
  { editor = readFileSync('src/Editor.tsx', 'utf8'), timeoutMs = 10000 }: Timeout & { editor?: string } = {}) {
  if (!value.trim() || value.length > 100) throw Error('Invalid synthetic title');
  const run = createTest(app, { timeoutMs });
  await run.wait(list);
  const press = await run.press({ testID: 'create' });
  await run.wait([{ ...title, value: '' }, { ...discard, absent: true }]);
  const { components } = await run.owners(title);
  const source = components.find(c => c.name === 'TextInput')?.source;
  const lines = editor.split('\n');
  if (!components.some(c => c.name === 'Editor') || !source || source.file !== 'src/Editor.tsx' ||
      !lines[source.line - 1]?.startsWith('<TextInput', source.column - 1) ||
      !/^<TextInput\s+[^>]*\btestID="title"/.test(lines.slice(source.line - 1).join('\n').slice(source.column - 1)))
    throw Error('Expected Editor and the title TextInput at the reported JSX location');
  const fill = await run.fill(title, value);
  await run.wait([{ ...title, value }, discard]);
  return { press, fill, source, confirmed: true };
}

// Classify only the last assertion. A caller can independently recheck the
// effect after failure, without replaying the action or changing the verdict.
export function missingDiscard(error: unknown) {
  if (!(error instanceof TestFailure)) return false;
  const { stage, code, conditions } = error.report;
  const [input, button] = conditions;
  return stage === 'wait' && code === 'TIMEOUT' && conditions.length === 2 &&
    input?.match === 'one' && input.value === 'equal' && input.satisfied &&
    button?.expected === 'present' && button.match === 'none' && !button.satisfied;
}

export async function discardDraft(app: AppClient) {
  const run = createTest(app);
  await run.press(discard);
  await run.wait(list);
}

// From a fresh Relay project with an explicit RNBOX_CONTEXT and test data enabled:
// node /path/to/rnbox/dist/test/emb-e2e-draft.js
if (import.meta.main) {
  const { connect } = await import('../src/index.js');
  const app = await connect();
  try {
    console.log(JSON.stringify(await exerciseDraft(app, crypto.randomUUID())));
  } catch (error) {
    if (!(error instanceof TestFailure)) throw error;
    console.error(JSON.stringify({ missingDiscard: missingDiscard(error), ...error.report }));
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}
