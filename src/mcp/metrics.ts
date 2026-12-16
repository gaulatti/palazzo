import { Injectable } from '@nestjs/common';
/** palazzo_mcp_* families. Labels are closed enums (any other value counts as `other`); the credential is never a label. */
export const MCP_FAMILIES: Record<string, [string, Record<string, string[]>]> = {
  tool_calls: ['MCP tool calls by tool and result.', { tool: ['list_programs', 'get_now_playing', 'get_health', 'queue_song', 'queue_jingle'],
    result: ['ok', 'dry_run', 'refused_confirmation', 'refused_token', 'denied', 'error'] }],
  auth: ['MCP authentication outcomes.', { result: ['allow', 'deny', 'undecidable', 'unauthenticated', 'malformed', 'rate_limited'] }],
  oauth: ['OAuth sign-in proxy steps by result.', { step: ['register', 'authorize', 'consent', 'callback', 'token'], result: ['ok', 'rejected'] }],
};
@Injectable()
export class McpMetrics {
  private readonly counts = new Map<string, number>();
  private bump(family: string, ...values: string[]): void {
    const labels = Object.entries(MCP_FAMILIES[family][1]).map(([label, allowed], i) => `${label}="${allowed.includes(values[i]) ? values[i] : 'other'}"`);
    const key = `palazzo_mcp_${family}_total{${labels.join(',')}}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }
  recordToolCall(tool: string, result: string): void { this.bump('tool_calls', tool, result); }
  recordAuth(result: string): void { this.bump('auth', result); }
  recordOAuth(step: string, result: string): void { this.bump('oauth', step, result); }
  render(): string {
    return Object.entries(MCP_FAMILIES).map(([family, [help]]) => {
      const name = `palazzo_mcp_${family}_total`;
      const samples = [...this.counts].filter(([key]) => key.startsWith(`${name}{`)).map(([key, value]) => `${key} ${value}\n`);
      return `# HELP ${name} ${help}\n# TYPE ${name} counter\n${samples.join('')}`;
    }).join('');
  }
}
