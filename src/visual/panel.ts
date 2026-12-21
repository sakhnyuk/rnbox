import { emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { Address, Command, SessionInfo, Status } from '../commands.js';
import { VisualError, type PanelClient } from '../visual-api.js';

type Terminal = { input: NodeJS.ReadStream; output: NodeJS.WriteStream };
const same = (a: Address, b?: Address | null) =>
  a.hostRunId === b?.hostRunId && a.sessionId === b.sessionId && a.generation === b.generation;

function label(raw: string, max = 40) {
  // Route names and session labels can originate in a project. Never put terminal
  // control sequences, links, credentials or unbounded strings on the screen.
  if (raw.length > 1024 || /:\/\/|bearer\s|(?:token|password|secret)\s*[=:]|[a-f0-9]{64}/i.test(raw)) return '…';
  const clean = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function render(status: Status | undefined, selected: SessionInfo | undefined, notice: string, output: NodeJS.WriteStream) {
  const width = Math.max(1, (output.columns || 80) - 1);
  const height = Math.max(1, output.rows || 24);
  const lines: string[] = [];
  if (!status) lines.push('RNBox   Disconnected from server');
  else {
    const { sessions, window, host } = status;
    const owner = sessions.find(s => same(s, window.owner));
    const platform = host ? host.platform ?? 'android' : 'host disconnected';
    const shared = host?.sharedResources.slice(0, 8).map(v => label(v, 24)).join(', ');
    const incomplete = host && (!host.resources || Object.values(host.resources).includes('unknown'));
    lines.push(
      `RNBox   ${platform}   ${status.mode}   Server PID ${status.pid}   Sessions ${sessions.length}`,
      'Shared resources   ' + (shared || '—') + (incomplete ? '   Incomplete data' : '') +
        (selected?.requireIsolated?.length ? '   Isolation required ' + label(selected.requireIsolated.join(', ')) : ''),
      `Window   ${window.uncertain ? 'UNKNOWN' : owner ? label(owner.name, 18) : '—'}` +
        `   ${window.pinned ? 'PIN' : 'unpinned'}   ${window.active ?? 'waiting'}   Queued ${window.queued}`,
      '',
    );
    const index = selected ? sessions.indexOf(selected) : -1;
    const count = Math.max(1, height - 10);
    const start = Math.max(0, Math.min(index - Math.floor(count / 2), sessions.length - count));
    for (const [i, s] of sessions.slice(start, start + count).entries()) {
      const route = s.route ? label(s.route.name, 22) + ' @' + s.route.revision : '—';
      const mode = window.uncertain ? '?' : s.shown ? (window.pinned ? 'PIN' : 'window') : 'hidden';
      const line = `${i + start + 1}  ${label(s.name, 18)}  g${s.generation}  ${mode}  ` +
        `Metro ${s.metroAlive ? '✓' : '×'}  ${route}  ·  ${label(s.project.split('/').at(-1) ?? '')}`;
      lines.push((s === selected ? '› ' : '  ') + line);
    }
    if (!sessions.length) lines.push('No sessions');
    lines.push('', selected ? 'Project   ' + label(selected.project, width) : 'Select a session with the arrow keys',
      selected ? `Metro PID ${selected.metroPid}   Revision ${selected.revision}   Route ` +
        (selected.route ? label(selected.route.name) + ' @' + selected.route.revision : 'unknown') : '');
  }
  lines.push('', notice, width >= 79 ?
    '↑↓ select  Enter show  p pin/unpin  h hide  i route  r refresh  q quit' :
    'q quit · ↑↓ · Enter · p pin · h hide · i route · r refresh');
  const frame = lines.map(line => line.length > width ? line.slice(0, width - 1) + '…' : line);
  if (frame.length > height) frame.splice(Math.max(0, height - 2), frame.length - height);
  return '\x1b[H\x1b[2J' + frame.map(line => line.startsWith('› ') ? '\x1b[7m' + line + '\x1b[0m' : line).join('\r\n');
}

export async function panel(client: PanelClient, { input, output }: Terminal = { input: process.stdin, output: process.stdout }) {
  if (!input.isTTY || !output.isTTY) {
    throw new VisualError('TTY_REQUIRED', 'Interactive terminal required. For JSON, use rnbox session list --json');
  }
  const controller = new AbortController();
  let status: Status | undefined, selected: SessionInfo | undefined;
  let notice = 'Connecting…';
  let busy = false, stopped = false, initial = true, confirmInspect = false;
  let lastFrame = '';
  const paint = () => {
    if (stopped) return;
    const frame = render(status, selected, notice, output);
    if (lastFrame !== frame) output.write(frame);
    lastFrame = frame;
  };

  async function refresh(action?: Command) {
    if (busy || stopped) return;
    busy = true;
    try {
      if (action) {
        notice = 'Running ' + action.op;
        paint();
        const reply = await client.request(action, controller.signal);
        if (stopped) return;
        notice = reply.ok ? 'Done' : 'error' in reply ? label(reply.error.code) : 'Command rejected';
      }
      const next = await client.request({ op: 'list' }, controller.signal);
      if (!next.ok || next.op !== 'list') throw new Error();
      if (stopped) return;
      if (!status && !action) notice = '';
      status = next;
      const current = initial ? next.sessions[0] : next.sessions.find(s => same(s, selected));
      if (selected && !current) {
        notice = 'The session address changed. Select it again';
        confirmInspect = false;
      }
      initial = false;
      selected = current;
    } catch {
      status = selected = undefined;
      confirmInspect = false;
      notice = action ? 'Connection lost. Check the command outcome' : 'Server unavailable';
    } finally {
      busy = false;
      paint();
    }
  }

  const { promise, resolve } = Promise.withResolvers<void>();
  function stop() {
    stopped = true;
    resolve();
  }
  function keypress(_: string, key: Key) {
    const name = key.name;
    if (name === 'q' || (key.ctrl && name === 'c')) return stop();
    if (busy || stopped) return;
    const confirmed = confirmInspect;
    confirmInspect = false;
    if (name === 'r') {
      notice = '';
      return void refresh();
    }
    if (!status) return;
    if (name === 'up' || name === 'down') {
      const sessions = status.sessions;
      if (!sessions.length) return;
      const index = selected ? sessions.indexOf(selected) : name === 'down' ? -1 : 0;
      selected = sessions[(index + (name === 'down' ? 1 : -1) + sessions.length) % sessions.length];
      notice = '';
      return paint();
    }
    if (!selected) return;
    const { hostRunId, sessionId, generation } = selected;
    const target = { hostRunId, sessionId, generation };
    switch (name) {
      case 'return': case 'enter':
        return void refresh({ op: 'show', target, switch: true });
      case 'h':
        return void refresh({ op: 'hide', target });
      case 'p':
        return void refresh(status.window.pinned && same(target, status.window.owner) ?
          { op: 'unpin', target } : { op: 'show', target, switch: true, pin: true });
      case 'i':
        if (!confirmed) {
          confirmInspect = true;
          notice = 'inspect can change the revision and invalidate references. Press i again to confirm';
          return paint();
        }
        return void refresh({ op: 'inspect', target, ...(status.host?.capabilities.includes('react') && { react: true }) });
    }
  }

  const raw = input.isRaw, flowing = input.readableFlowing;
  const keys = new PassThrough();
  emitKeypressEvents(keys);
  keys.on('keypress', keypress);
  const timer = setInterval(() => void refresh(), 2000);
  try {
    output.write('\x1b[?1049h\x1b[?25l');
    output.on('resize', paint);
    input.on('end', stop);
    input.on('close', stop);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    input.setRawMode(true);
    input.pipe(keys);
    paint();
    void refresh();
    await promise;
  } finally {
    stopped = true;
    controller.abort();
    clearInterval(timer);
    input.unpipe(keys);
    keys.destroy();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
    input.off('end', stop);
    input.off('close', stop);
    output.off('resize', paint);
    input.setRawMode(raw);
    if (flowing) input.resume();
    else input.pause();
    output.write('\x1b[?25h\x1b[?1049l');
  }
}
