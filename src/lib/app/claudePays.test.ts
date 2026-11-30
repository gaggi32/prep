import { expect, test } from 'vitest';

import { paidBy } from './claudePays';

const paid = (authMethod: string | null, apiKeySource = 'none', otherServer = false) =>
  paidBy({ authMethod, apiKeySource, otherServer });

test('says "your subscription" only when nothing speaks against it', () => {
  expect(paid('claude.ai')).toBe('your subscription');
  for (const method of ['oauth_token', 'third_party', 'api_key', 'something new', null]) {
    expect(paid(method)).not.toContain('subscription');
  }
  expect(paid('claude.ai', 'ANTHROPIC_API_KEY')).not.toContain('subscription');
  expect(paid('claude.ai', 'none', true)).toBe('the server in ANTHROPIC_BASE_URL');
});

test('names a key, but a token before it', () => {
  expect(paid('api_key', 'ANTHROPIC_API_KEY')).toBe('an API key (ANTHROPIC_API_KEY)');
  expect(paid('oauth_token', 'ANTHROPIC_API_KEY')).toBe('a sign-in token set on this computer');
});
