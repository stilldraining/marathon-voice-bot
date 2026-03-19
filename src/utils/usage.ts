import { log } from './logger';

export interface QueryRecord {
  userId: string;
  userTranscript: string;
  botTranscript: string;
  toolCalls: string[];
  tokensUsed: number;
  e2eMs: number;
  rateLimited: boolean;
  interrupted: boolean;
  timestamp: number;
}

const queryHistory: QueryRecord[] = [];
const MAX_HISTORY = 500;

export function recordQuery(record: QueryRecord): void {
  queryHistory.push(record);
  if (queryHistory.length > MAX_HISTORY) queryHistory.shift();

  const tools = record.toolCalls.length > 0 ? ` tools=[${record.toolCalls.join(',')}]` : '';
  const flags = [
    record.rateLimited ? 'rate-limited' : '',
    record.interrupted ? 'interrupted' : '',
  ].filter(Boolean).join(' ');

  log('usage', `user=${record.userId} tokens=${record.tokensUsed} e2e=${record.e2eMs}ms${tools}${flags ? ` [${flags}]` : ''}`);
  log('usage', `  Q: "${record.userTranscript}"`, 'debug');
  log('usage', `  A: "${record.botTranscript.slice(0, 100)}${record.botTranscript.length > 100 ? '...' : ''}"`, 'debug');
}

export interface UsageSummary {
  totalQueries: number;
  totalTokens: number;
  avgTokensPerQuery: number;
  avgE2eMs: number;
  toolCallBreakdown: Record<string, number>;
  rateLimitedCount: number;
  interruptedCount: number;
  uniqueUsers: number;
}

export function getUsageSummary(): UsageSummary {
  if (queryHistory.length === 0) {
    return {
      totalQueries: 0,
      totalTokens: 0,
      avgTokensPerQuery: 0,
      avgE2eMs: 0,
      toolCallBreakdown: {},
      rateLimitedCount: 0,
      interruptedCount: 0,
      uniqueUsers: 0,
    };
  }

  const totalTokens = queryHistory.reduce((s, q) => s + q.tokensUsed, 0);
  const totalE2e = queryHistory.reduce((s, q) => s + q.e2eMs, 0);
  const toolBreakdown: Record<string, number> = {};
  for (const q of queryHistory) {
    for (const tool of q.toolCalls) {
      toolBreakdown[tool] = (toolBreakdown[tool] || 0) + 1;
    }
  }

  const users = new Set(queryHistory.map(q => q.userId));

  return {
    totalQueries: queryHistory.length,
    totalTokens,
    avgTokensPerQuery: Math.round(totalTokens / queryHistory.length),
    avgE2eMs: Math.round(totalE2e / queryHistory.length),
    toolCallBreakdown: toolBreakdown,
    rateLimitedCount: queryHistory.filter(q => q.rateLimited).length,
    interruptedCount: queryHistory.filter(q => q.interrupted).length,
    uniqueUsers: users.size,
  };
}

export function getRecentQueries(count = 10): QueryRecord[] {
  return queryHistory.slice(-count);
}
