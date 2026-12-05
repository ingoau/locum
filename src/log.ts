// Minimal structured logging to stdout/stderr (journald adds timestamps under systemd).

type Fields = Record<string, unknown>;

function line(level: string, msg: string, fields?: Fields): string {
  const extra = fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : "";
  return `${new Date().toISOString()} ${level} ${msg}${extra}`;
}

export const log = {
  info: (msg: string, fields?: Fields) => console.log(line("INFO", msg, fields)),
  warn: (msg: string, fields?: Fields) => console.warn(line("WARN", msg, fields)),
  error: (msg: string, fields?: Fields) => console.error(line("ERROR", msg, fields)),
};
