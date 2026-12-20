import type { NetworkChange, NetworkInspector, NetworkSummary } from '@rnbox/client';

type Result = NetworkChange | Awaited<ReturnType<NetworkInspector[Exclude<keyof NetworkInspector, 'watch'>]>>;

// Keep terminal control sequences and Unicode line separators out of both
// formats. JSON consumers still get exactly the values returned by the SDK.
function escapeControls(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
    char.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

function table(rows: (NetworkSummary & { offsetMs?: number; overlaps?: string[] })[]) {
  function describe(info: NetworkSummary['request']) {
    const size = info.size ? ' ' + info.size.bytes + 'B/' + info.size.method : '';
    return info.state + size + (info.truncated ? ' truncated' : '');
  }
  const lines = rows.map(row => [
    row.ms, row.durationMs ?? '-', row.method, row.status ?? '-', row.state, row.url ?? '-',
    describe(row.request), describe(row.response), row.ref,
    ...(row.offsetMs !== undefined ? ['+' + row.offsetMs + 'ms', row.overlaps?.join(',') || '-'] : []),
  ].map(value => escapeControls(String(value))).join('\t'));
  const extra = rows[0]?.offsetMs === undefined ? '' : '\toffset\toverlaps';
  return ['ms\tdurationMs\tmethod\tHTTP\tstate\turl\trequest\tresponse\tref' + extra, ...lines].join('\n');
}

export function formatNetwork(action: string, result: Result, json: boolean) {
  if (json) return escapeControls(JSON.stringify({ ok: true, op: 'network ' + action, result }));
  if ('stopped' in result) return 'Запись остановлена.';
  if ('cleared' in result) return 'Детали удалены.';
  if ('id' in result) return 'id=' + escapeControls(result.id) + '\ncursor=' + escapeControls(result.cursor);
  const lines = [table('rows' in result ? result.rows : 'row' in result ? [result.row] : [result])];
  if ('sections' in result) lines.push(escapeControls(JSON.stringify(result.sections)));
  if ('lost' in result) {
    const { lost, evicted, dropped } = result;
    lines.push((lost || dropped || evicted ? 'Неполные данные. ' : '') +
      'lost=' + lost + ' evicted=' + evicted + ' dropped=' + dropped);
  }
  if ('hasMore' in result) lines.push('hasMore=' + result.hasMore);
  if ('cursor' in result) lines.push('cursor=' + escapeControls(result.cursor));
  return lines.join('\n');
}
