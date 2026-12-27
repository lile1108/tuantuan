import type { RedactedLogEntry } from "./types.js";

export type LogSink = (entry: RedactedLogEntry) => void;

export class RedactedLogger {
  private readonly sink: LogSink;
  private readonly entries: RedactedLogEntry[] = [];
  private readonly retainInMemory: boolean;

  constructor(options: { sink?: LogSink; retainInMemory?: boolean } = {}) {
    this.sink =
      options.sink ??
      ((entry) => {
        process.stderr.write(`${JSON.stringify(entry)}\n`);
      });
    this.retainInMemory = options.retainInMemory ?? false;
  }

  log(entry: Omit<RedactedLogEntry, "ts">): RedactedLogEntry {
    const full: RedactedLogEntry = {
      ts: new Date().toISOString(),
      ...entry,
    };
    if (this.retainInMemory) {
      this.entries.push(full);
    }
    this.sink(full);
    return full;
  }

  getEntries(): readonly RedactedLogEntry[] {
    return this.entries;
  }
}
