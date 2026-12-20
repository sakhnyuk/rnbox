import { capabilities, planRequest, traceGrants, type AdapterInput, type InstallPlan, type PlanRequest, type Report } from './contracts.js';

export function planEmbedded(report: Report, request: PlanRequest): InstallPlan {
  const parsed = planRequest.safeParse(request);
  if (report.version !== 1 || !parsed.success) throw new Error('INVALID_SETUP_REQUEST');
  const { platform, operations, testData, networkInspector } = parsed.data;
  const target = report[platform];
  const selector = operations.some(op => ['wait', 'press', 'fill', 'owners', 'react'].includes(op));
  const selected = capabilities.filter(op => operations.includes(op) || (op === 'inspect' && selector));
  const blockers = [...report.checks, ...target.checks].filter(c => c.state !== 'confirmed');
  if (target.device.state === 'limited') blockers.push(target.device);
  const prerequisites = [...report.environment, ...target.environment, target.device]
    .filter(c => c.state !== 'confirmed' && !blockers.includes(c));
  const plan: InstallPlan = {
    version: 1, state: 'blocked', request: parsed.data, blockers, prerequisites,
    reasons: selected.map(capability => ({ capability, source: operations.includes(capability) ? 'requested' : 'selector' })),
    changes: [], verify: [],
  };
  const native = target.input;
  if (blockers.length || !report.js || !native || native.platform !== platform) return plan;

  const observers: AdapterInput['observers'] = [];
  if (selected.some(op => op === 'owners' || op === 'react' || op === 'profile')) observers.push('fiber', 'jsx');
  if (selected.includes('network')) observers.push('xhr');
  if (selected.includes('logs')) observers.push('console');
  if (selected.includes('errors')) observers.push('exceptions');
  if (selected.includes('profile')) observers.push('recorder');
  const policy = { capabilities: selected, testData: testData === true && selected.includes('inspect'),
    ...(networkInspector && { networkInspector }) };
  plan.adapter = { native, js: report.js, build: 'Debug', policy, observers };
  plan.state = 'candidate';
  function change(path: string, action: string, undo = 'Удалить только свой неизменённый блок.') {
    plan.changes.push({ path, action, undo });
  }
  change(report.js.entry, 'Подключить мост только в Debug на ' + platform + '.');
  if (observers.length) change(report.js.metro, 'Ограничить источники и трансформацию выбранной платформой в dev.');
  const { correlation, transport } = traceGrants(policy);
  if (native.platform === 'android') {
    if (transport.routes || (correlation.routes && !correlation.missing.length))
      change(native.module + '/build.gradle', 'Подключить выбранные преобразования только в Debug.');
    change(native.application, 'Зарегистрировать Debug-модуль в PackageList.');
    change(native.debugSources, 'Добавить исходники адаптера.', 'Сверить хеши и удалить только созданные файлы.');
  } else {
    change(native.scene, 'Связать Debug-модуль с окном и фабрикой сцены.');
    change(native.project + '/project.pbxproj', 'Подключить адаптер в Debug.', 'Удалить только свои записи проекта.');
  }
  plan.verify = [
    'Сверить приватную установку и платформу с hello после пересборки Debug.',
    'Проверить каждую выбранную операцию и отказ при запросе отключённых возможностей.',
    'Проверить отсутствие инструментов и подключения в полной Release-сборке.',
    'После удаления остановить свой слушатель, отозвать доступ и проверить обычный запуск.',
  ];
  if (networkInspector) plan.verify.push(
    'Сверить status.networkInspector и доступные поля. Сбор деталей XHR включается отдельной командой network start.');
  if (correlation.routes || transport.routes) plan.verify.push(
    'Сверить bridgeVersion 4 и доступность каждого источника в status.networkInspector.extensions перед записью.');
  return plan;
}
