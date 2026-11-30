// What Settings → Test says Claude's answer was paid with. "Your subscription"
// only when Claude Code says so and nothing speaks against it (RUNNER.md §7).

import type { ClaudeTest } from './native';

export function paidBy(t: Pick<ClaudeTest, 'apiKeySource' | 'authMethod' | 'otherServer'>): string {
  if (t.otherServer) return 'the server in ANTHROPIC_BASE_URL';
  // Before the key: Claude Code takes the token when both are set.
  if (t.authMethod === 'oauth_token') return 'a sign-in token set on this computer';
  if (t.authMethod === 'third_party') return 'a cloud provider';
  if (t.apiKeySource && t.apiKeySource !== 'none') return `an API key (${t.apiKeySource})`;
  if (t.authMethod === 'api_key') return 'an API key';
  return t.authMethod === 'claude.ai' ? 'your subscription' : 'the account set up in Claude Code';
}
