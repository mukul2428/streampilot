/**
 * Structured logs as JSON lines on stderr. Never stdout: with the stdio transport,
 * stdout carries the MCP protocol and anything else written there corrupts it.
 */
export function log(message: string, fields: Record<string, unknown> = {}): void {
  process.stderr.write(
    `${JSON.stringify({ time: new Date().toISOString(), service: 'mcp-server', message, ...fields })}\n`,
  );
}
