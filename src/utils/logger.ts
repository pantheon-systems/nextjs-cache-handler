/**
 * Logger whose debug and info output appears only with CACHE_DEBUG=true or 1,
 * so verbose logs stay out of production; warn and error always appear.
 */

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

function isDebugEnabled(): boolean {
  const debugValue = process.env.CACHE_DEBUG;
  return debugValue === 'true' || debugValue === '1';
}

function formatMessage(handlerName: string, message: string): string {
  return `[${handlerName}] ${message}`;
}

export function createLogger(handlerName: string) {
  return {
    debug: (message: string, ...args: unknown[]) => {
      if (isDebugEnabled()) {
        console.log(formatMessage(handlerName, message), ...args);
      }
    },

    info: (message: string, ...args: unknown[]) => {
      if (isDebugEnabled()) {
        console.log(formatMessage(handlerName, message), ...args);
      }
    },

    warn: (message: string, ...args: unknown[]) => {
      console.warn(formatMessage(handlerName, message), ...args);
    },

    error: (message: string, ...args: unknown[]) => {
      console.error(formatMessage(handlerName, message), ...args);
    },
  };
}

export type Logger = ReturnType<typeof createLogger>;

/**
 * A list for a log line: the first few values and how many were left out.
 * A purge can name tens of thousands of paths, and the line is built even when
 * debug logging is off.
 */
export function summarizeList(values: string[], show: number = 10): string {
  if (values.length <= show) {
    return values.join(', ');
  }
  return `${values.slice(0, show).join(', ')} and ${values.length - show} more`;
}
