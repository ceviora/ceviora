/** The `code` of an error (a Prisma error: `P2010`), when it is a string. Never the message: that can quote a statement or a value. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** The kind of an error for a log: its class name (`TypeError`), or the type of what was thrown. Never the message. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
