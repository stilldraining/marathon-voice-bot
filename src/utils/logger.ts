export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const currentLevel: LogLevel = (process.env.LOG_LEVEL as LogLevel) || 'info';

function shouldLog(level: LogLevel): boolean {
  return LOG_LEVEL_RANK[level] >= LOG_LEVEL_RANK[currentLevel];
}

function formatTimestamp(): string {
  return new Date().toISOString().slice(11, 23);
}

export function log(stage: string, message: string, level: LogLevel = 'info'): void {
  if (!shouldLog(level)) return;
  const ts = formatTimestamp();
  const prefix = level === 'info' ? '' : ` ${level.toUpperCase()}`;
  console.log(`[${ts}] [${stage}]${prefix} ${message}`);
}

export function logDebug(stage: string, message: string): void {
  log(stage, message, 'debug');
}

export function logWarn(stage: string, message: string): void {
  log(stage, message, 'warn');
}

export function logError(stage: string, message: string): void {
  log(stage, message, 'error');
}

const e2eLatencies: number[] = [];
const MAX_STORED_LATENCIES = 100;

export function timer(stage: string): () => void {
  const start = performance.now();
  return () => {
    const elapsed = performance.now() - start;
    log(stage, `${elapsed.toFixed(0)}ms`);
    if (stage === 'e2e') {
      e2eLatencies.push(elapsed);
      if (e2eLatencies.length > MAX_STORED_LATENCIES) e2eLatencies.shift();
    }
  };
}

export interface LatencyStats {
  avg: number;
  p50: number;
  p95: number;
  min: number;
  max: number;
  count: number;
}

export function getLatencyStats(): LatencyStats {
  if (e2eLatencies.length === 0) {
    return { avg: 0, p50: 0, p95: 0, min: 0, max: 0, count: 0 };
  }
  const sorted = [...e2eLatencies].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    avg: Math.round(sum / sorted.length),
    p50: Math.round(sorted[Math.floor(sorted.length * 0.5)]),
    p95: Math.round(sorted[Math.floor(sorted.length * 0.95)]),
    min: Math.round(sorted[0]),
    max: Math.round(sorted[sorted.length - 1]),
    count: sorted.length,
  };
}

const bootTime = Date.now();

export function getUptime(): { ms: number; formatted: string } {
  const ms = Date.now() - bootTime;
  const seconds = Math.floor(ms / 1000) % 60;
  const minutes = Math.floor(ms / 60_000) % 60;
  const hours = Math.floor(ms / 3_600_000);
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return { ms, formatted: parts.join(' ') };
}
