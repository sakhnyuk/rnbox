function row(run, scenario) {
  const { id, package: name, operation, evidence } = scenario;
  const { spec, host, baseline, build } = run;
  const reference = baseline?.cases.find(item => item.id === id);
  const probe = run.probes.find(item => item.id === id);
  const limitations = [];
  const missing = [];
  const declaredShared = host?.sharedResources.includes(id);
  if (declaredShared) limitations.push('shared-resource');
  if (id === 'mmkv') limitations.push('subscriptions-unsupported');
  if (probe?.sharedData) limitations.push('observed-shared-data');
  if (probe?.persisted) limitations.push('persistent-data');
  if (evidence === 'gesture') missing.push('physical-input');
  if (evidence === 'visual') missing.push('visual-review');
  if (reference?.status !== 'passed' || baseline?.launch !== 'passed' ||
      baseline.build.clean !== 'passed' || baseline.build.cache !== 'passed') missing.push('ordinary');
  if (build?.clean !== 'miss' || build?.cache !== 'hit') missing.push('build-cache');
  if (build?.issue) missing.push(build.issue.code);
  if (!(run.sessions >= 2)) missing.push('sessions');
  if (!host) missing.push('host');
  if (!probe?.hmr) missing.push('hmr');
  if (!probe?.hidden || !probe.screenshot || !probe.lifecycle) missing.push('session-checks');
  if (probe?.cleanup.length) missing.push('cleanup');
  if (probe?.error || run.error) missing.push(probe?.error?.code ?? run.error.code);
  const isolationFailure = (probe?.sharedData && (!declaredShared || id === 'async-storage')) ||
    (id === 'async-storage' && probe?.persisted);
  const status = isolationFailure ? 'incompatible' : missing.length ? 'unverified'
    : limitations.length ? 'limited' : 'verified';
  return {
    id, package: name, version: spec.versions[name], operation,
    requires: scenario.requires, evidence, status,
    ordinary: reference?.status ?? 'unverified',
    rnbox: probe?.error || probe?.cleanup.length ? 'failed' : probe?.lifecycle ? 'passed' : 'unverified',
    adapter: id === 'async-storage' && host && build?.native?.[name] ? 'session-memory' : 'unknown',
    declaredShared, observedShared: probe?.sharedData ?? (evidence === 'storage' && probe?.lifecycle ? false : undefined),
    limitations, missing,
  };
}

export function matrix(run) {
  const { platform, profile, versions, arch, hermes, fabric } = run.spec;
  const rows = run.spec.cases.map(scenario => row(run, scenario));
  // Resolve prerequisites in dependency order. Cycles cannot verify themselves.
  const confirmed = new Set();
  let previous;
  do {
    previous = confirmed.size;
    for (const item of rows) {
      if (item.rnbox === 'passed' && ['verified', 'limited'].includes(item.status) &&
          (item.requires ?? []).every(dep => confirmed.has(dep))) confirmed.add(item.id);
    }
  } while (confirmed.size !== previous);
  for (const item of rows) {
    for (const dep of item.requires ?? []) {
      if (!confirmed.has(dep)) item.missing.push('requires:' + dep);
    }
    if (item.missing.length && item.status !== 'incompatible') item.status = 'unverified';
  }
  return {
    schemaVersion: 1, platform, profile, versions, arch, hermes, fabric,
    ordinaryBuild: run.baseline?.build, ordinaryLaunch: run.baseline?.launch,
    rnboxBuild: run.build, host: run.host, rows,
  };
}

const statuses = {
  verified: 'проверено', limited: 'ограничено', incompatible: 'несовместимо', unverified: 'не проверено',
  passed: 'успех', failed: 'сбой',
};

export function markdown(data) {
  const { platform, profile, versions, rows, ordinaryBuild, rnboxBuild, host } = data;
  const builds = build => build ? build.clean + ' / ' + build.cache : 'нет данных';
  return [
    '# ' + platform + ' arm64 · ' + profile + ' · RN ' + versions['react-native'] + ' · Hermes Fabric',
    '',
    'Чистая сборка и кеш обычного приложения — ' + builds(ordinaryBuild) + '.',
    'Хост RNBox — ' + builds(rnboxBuild) + '.',
    'Общие ресурсы хоста — ' + (host ? host.sharedResources.join(', ') || 'не объявлены' : 'нет данных') + '.',
    '',
    '| Библиотека | Версия | Обычная операция | RNBox | Адаптер | Статус | Ограничения и пропуски |',
    '|---|---|---|---|---|---|---|',
    ...rows.map(r => '| ' + [r.package, r.version, statuses[r.ordinary], statuses[r.rnbox],
      r.adapter, statuses[r.status], [...r.limitations, ...r.missing].join(', ')].join(' | ') + ' |'),
    '',
  ].join('\n');
}
