import type { DiagnosticSignal, SourceFrame } from '../diagnostics-protocol.js';
import type { Address } from '../commands.js';
import type { Failure, Platform, Request } from '../protocol.js';
import type { EnvironmentIssue } from '../build/diagnostics.js';

type Level = 'info' | 'warning' | 'error' | 'fatal';
type Entry = [Level, string, string, boolean];
const check = 'Проверьте diagnose и исправьте причину в проекте.';
const restart = 'Исправьте причину и создайте новое поколение через reset.';
const confirm = 'Сверьте health и последнее подтверждённое состояние.';
const build = 'Проверьте файл и исправьте сборку Metro.';
const entries = {
  JS_EXCEPTION: ['error', 'Исключение JavaScript', restart, false],
  JS_REJECTION: ['error', 'Отклонён Promise без обработчика', restart, false],
  JS_COVERAGE_INCOMPLETE: ['warning', 'Неполное наблюдение JavaScript', restart, false],
  REACT_ERROR: ['error', 'Ошибка рендера React', 'Исправьте рендер и дождитесь успешного обновления.', false],
  REACT_WARNING: ['warning', 'Предупреждение React', check, false],
  REACT_COMMIT: ['info', 'Подтверждён рендер React', confirm, false],
  CONSOLE_LOG: ['info', 'Сообщение console.log', confirm, false],
  CONSOLE_WARNING: ['warning', 'Предупреждение console.warn', check, false],
  CONSOLE_ERROR: ['error', 'Вызван console.error', check, false],
  HMR_ERROR: ['error', 'Ошибка горячего обновления', build, false],
  HMR_APPLIED: ['info', 'Обновление применено', 'Дождитесь успешного рендера.', false],
  NATIVE_LOAD_FAILED: ['error', 'Не удалось загрузить приложение', restart, false],
  NATIVE_READY: ['info', 'Поверхность приложения смонтирована', confirm, false],
  NATIVE_RUNTIME_ERROR: ['error', 'Ошибка нативного runtime', restart, false],
  NATIVE_FATAL: ['fatal', 'Критическая ошибка нативного хоста', restart, false],
  NATIVE_COVERAGE_INCOMPLETE: ['warning', 'Неполное наблюдение нативного runtime', restart, false],
  METRO_CONFIG: ['error', 'Ошибка конфигурации Metro', build, false],
  METRO_START: ['error', 'Metro не запустился', build, true],
  METRO_EXIT: ['error', 'Процесс Metro завершился', 'Пересоздайте сессии этого проекта.', false],
  METRO_BUILD: ['error', 'Ошибка сборки Metro', build, false],
  BABEL_TRANSFORM: ['error', 'Ошибка преобразования Babel', build, false],
  MODULE_RESOLUTION: ['error', 'Не удалось разрешить модуль', 'Проверьте путь импорта и зависимости.', false],
  METRO_BUILD_OK: ['info', 'Сборка Metro завершилась', confirm, false],
} satisfies Record<DiagnosticSignal['code'], Entry>;

export type Detail = {
  source: DiagnosticSignal['source'] | 'core' | 'android' | 'ios';
  level: Level; stage: string; code: string; reason: string; hint: string; retryable: boolean;
  frames?: SourceFrame[]; dropped?: number; logDropped?: number; commitSeq?: number;
  operation?: Request['op']; outcome?: 'rejected' | 'unknown';
};
export type DiagnosticEvent = Detail & {
  seq: number; at: number; platform: Platform; hostRunId: string;
  scope: 'host' | 'metro' | 'runtime'; address?: Address; requestId?: string; workerId?: string;
};
export function describe(event: DiagnosticSignal): Detail {
  const { source, stage, code, dropped } = event;
  const [normal, reason, hint, retryable] = entries[code];
  const level = 'fatal' in event && event.fatal ? 'fatal' : normal;
  return { source, stage, code, level, reason, hint: level === 'fatal' ? restart : hint, retryable, ...(dropped && { dropped }),
    ...('logDropped' in event && event.logDropped && { logDropped: event.logDropped }),
    ...('commitSeq' in event && { commitSeq: event.commitSeq }) };
}

export function commandFailure(reply: Failure, stage: string): Detail {
  const { code, outcome } = reply.error;
  const unknown = outcome === 'unknown';
  return { source: 'core', level: 'error', stage, code, outcome, operation: reply.op,
    reason: unknown ? 'Исход отправленной команды неизвестен' : 'Команда отклонена',
    hint: unknown ? 'Перед повтором проверьте фактическое состояние.' : confirm,
    retryable: !unknown && ['TIMEOUT', 'WINDOW_BUSY', 'SESSION_BUSY'].includes(code) };
}

export function deviceFailure(issue: EnvironmentIssue): Detail {
  const { code, reason, stage, source, hint, retryable } = issue;
  return { code, reason, stage, source, hint, retryable, level: 'error' };
}
