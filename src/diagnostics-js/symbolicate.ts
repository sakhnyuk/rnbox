import type { ChildProcess } from 'node:child_process';
import { jsSignalSchema, sourceFramesSchema, type JSSignal, type SourceFrame } from '../diagnostics-protocol.js';

export function symbolicator(child: ChildProcess) {
  let nextId = 0;
  const waiting = new Map<number, (frames: SourceFrame[]) => void>();
  child.on('message', (message: any) => {
    const resolve = waiting.get(message?.symbolicated);
    if (resolve) resolve(sourceFramesSchema.safeParse(message.frames).data ?? []);
  });
  child.once('close', () => {
    for (const finish of waiting.values()) finish([]);
  });
  return async (event: JSSignal): Promise<SourceFrame[]> => {
    if (!child.connected || waiting.size >= 32 || !('frames' in event) || !event.frames) return [];
    const valid = jsSignalSchema.safeParse(event);
    if (!valid.success) return [];
    const id = ++nextId;
    return new Promise(resolve => {
      const timer = setTimeout(() => finish([]), 750);
      function finish(frames: SourceFrame[]) {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(frames);
      }
      waiting.set(id, finish);
      try {
        child.send({symbolicate: id, event: valid.data}, error => { if (error) finish([]); });
      } catch { finish([]); }
    });
  };
}
