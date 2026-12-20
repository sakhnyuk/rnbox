import type { NetworkChange, NetworkDetails, NetworkInspector, NetworkSummary } from '@rnbox/client';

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

function details({ correlation, transport, ...base }: NetworkDetails['sections']) {
  const lines: string[] = [];
  if (Object.keys(base).length || (!correlation && !transport)) lines.push(escapeControls(JSON.stringify(base)));
  for (const [name, section] of [['correlation', correlation], ['transport', transport]] as const) {
    if (!section) continue;
    const reason = 'reason' in section && section.reason ? ' reason=' + section.reason : '';
    lines.push(name + ' ' + section.state + reason + ' dropped=' + section.dropped);
  }
  if (correlation && 'nodes' in correlation) {
    lines.push(correlation.clock + ' observedThroughMs=' + correlation.observedThroughMs);
    for (const node of correlation.nodes) {
      const id = node.kind === 'action' ? ' actionId=' + node.actionId :
        node.kind === 'commit' ? ' commitSeq=' + node.commitSeq : '';
      lines.push('  #' + node.id + ' ' + node.kind + ' ' + node.source + ' ' + node.ms + 'ms' + id);
    }
    for (const edge of correlation.edges)
      lines.push('  #' + edge.from + ' → #' + edge.to + ' ' + edge.level + ' ' + edge.basis +
        (edge.reason ? ' ' + edge.reason : ''));
    for (const gap of correlation.gaps)
      lines.push('  ' + gap.fromKind + ' → ' + gap.toKind + ' unknown ' + gap.reason);
  }
  if (transport && 'transactions' in transport) {
    for (const item of [...transport.connections, ...transport.transactions]) {
      lines.push('kind' in item
        ? ['transaction', item.ordinal, item.kind, item.basis, item.outcome, item.protocol,
          'reuse=' + item.reuse, 'cache=' + item.cache, 'connections=' + (item.connectionOrdinals.join(',') || '-')].join(' ')
        : 'connection ' + item.ordinal + ' ' + item.outcome);
      for (const m of item.metrics) {
        const value = m.state === 'unavailable' ? 'unavailable ' + m.reason : m.unit === 'bytes'
          ? m.bytes + ' bytes ' + m.counter + ' ' + m.quality
          : [m.clock, m.from, m.startMs + 'ms', '→', m.to, m.endMs + 'ms', m.quality].join(' ');
        lines.push('  ' + m.source + ' ' + m.name + ' ' + value);
      }
    }
  }
  return lines;
}

export function formatNetwork(action: string, result: Result, json: boolean) {
  if (json) return escapeControls(JSON.stringify({ ok: true, op: 'network ' + action, result }));
  if ('stopped' in result) return 'Запись остановлена.';
  if ('cleared' in result) return 'Детали удалены.';
  if ('id' in result) return 'id=' + escapeControls(result.id) + '\ncursor=' + escapeControls(result.cursor);
  const lines = [table('rows' in result ? result.rows : 'row' in result ? [result.row] : [result])];
  if ('sections' in result) lines.push(...details(result.sections));
  if ('rows' in result && !result.rows.length) lines.push('В выборке нет совпадений.');
  if ('lost' in result) {
    const { lost, evicted, dropped } = result;
    lines.push((lost || dropped || evicted ? 'Неполные данные. ' : '') +
      'lost=' + lost + ' evicted=' + evicted + ' dropped=' + dropped);
  }
  if ('hasMore' in result) lines.push('hasMore=' + result.hasMore);
  if ('cursor' in result) lines.push('cursor=' + escapeControls(result.cursor));
  return lines.join('\n');
}
