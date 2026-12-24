import { redactSecrets } from "./security.ts";

export interface LogEntry {
  level: "info" | "warn" | "error" | "debug";
  event: string;
  requestId?: string;
  [key: string]: unknown;
}

export class Logger {
  private readonly debugEnabled: boolean;
  private readonly sink: (line: string) => void;

  constructor(debugEnabled = false, sink: (line: string) => void = (line) => process.stderr.write(`${line}\n`)) {
    this.debugEnabled = debugEnabled;
    this.sink = sink;
  }

  log(entry: LogEntry): void {
    if (entry.level === "debug" && !this.debugEnabled) return;
    const payload = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    this.sink(redactSecrets(payload));
  }

  info(event: string, fields: Record<string, unknown> = {}): void {
    this.log({ level: "info", event, ...fields });
  }

  error(event: string, fields: Record<string, unknown> = {}): void {
    this.log({ level: "error", event, ...fields });
  }

  debug(event: string, fields: Record<string, unknown> = {}): void {
    this.log({ level: "debug", event, ...fields });
  }
}
