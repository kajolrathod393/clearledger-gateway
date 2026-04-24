import { createWriteStream } from 'fs';
import { join } from 'path';

type Level = 'info' | 'warn' | 'error' | 'debug';

interface Entry {
  ts: string;
  level: Level;
  module: string;
  event: string;
  data?: Record<string, unknown>;
  error?: { message: string; stack?: string };
}

const logFile = createWriteStream(join(process.cwd(), 'gateway.log'), { flags: 'a' });

function write(level: Level, module: string, event: string, data?: Record<string, unknown>, err?: Error) {
  const entry: Entry = {
    ts: new Date().toISOString(),
    level,
    module,
    event,
    ...(data && { data }),
    ...(err && { error: { message: err.message, stack: err.stack } }),
  };
  const line = JSON.stringify(entry);
  if (process.env.NODE_ENV !== 'test') {
    process.stdout.write(line + '\n');
    logFile.write(line + '\n');
  }
}

export const logger = {
  info:  (module: string, event: string, data?: Record<string, unknown>) => write('info', module, event, data),
  warn:  (module: string, event: string, data?: Record<string, unknown>) => write('warn', module, event, data),
  error: (module: string, event: string, err?: Error, data?: Record<string, unknown>) => write('error', module, event, data, err),
  debug: (module: string, event: string, data?: Record<string, unknown>) => {
    if (process.env.LOG_LEVEL === 'debug') write('debug', module, event, data);
  },
};
