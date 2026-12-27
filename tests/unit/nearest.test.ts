import { describe, it, expect } from '@jest/globals';
import { didYouMean, nearestNames, unknownServer } from '../../src/search/nearest.js';

describe('nearest names', () => {
  const tools = ['list_issues', 'get_issue', 'create_pull_request', 'searchCode', 'x'];

  it.each([
    ['a missing letter', 'list_issue', 'list_issues'],
    ['another order', 'issuesList', 'list_issues'],
    ['another case', 'search_code', 'searchCode'],
    ['letters swapped', 'saerch_code', 'searchCode'],
    ['a word missing', 'pull_request', 'create_pull_request'],
    ['one letter', 'X', 'x'],
  ])('finds a name in spite of %s', (_label, wanted, name) => {
    expect(nearestNames(wanted, tools)[0]).toBe(name);
  });

  it('offers a few at most, and nothing when nothing is close', () => {
    expect(nearestNames('tool_1', ['tool_2', 'tool_3', 'tool_1a', 'tool_4'])).toHaveLength(3);
    expect(didYouMean('send_email', tools)).toBe('');
    expect(didYouMean('', tools)).toBe('');
    expect(didYouMean('get_issues', tools)).toBe(" Did you mean 'get_issue' or 'list_issues'?");
  });

  it('says which servers there are when none is close', () => {
    expect(unknownServer('githb', ['github', 'slack'])).toBe(
      "Server 'githb' is not configured. Did you mean 'github'?"
    );
    expect(unknownServer('jira', ['github', 'slack'])).toBe(
      "Server 'jira' is not configured. Configured: github, slack."
    );
    expect(unknownServer('jira', [])).toBe("Server 'jira' is not configured. No servers are configured.");
    const many = Array.from({ length: 21 }, (_, index) => `s${index}`);
    expect(unknownServer('jira', many)).toMatch(/s19, \.\.\.\.$/);
  });
});
