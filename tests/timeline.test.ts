import { afterEach, describe, expect, it, vi } from 'vitest';
import { TwitterClient } from '../src/lib/twitter-client.js';

const QUERY_ID = 'abcdefghijklmnopqrst_-';
const cookies = { authToken: 'test_auth', ct0: 'test_ct0', source: 'test' };

const pageHtml = (operation: string, variables: Record<string, unknown>) =>
  `<script>x={key:"${QUERY_ID}${JSON.stringify(JSON.stringify(variables)).slice(1, -1)}",name:"${operation}"}</script>`;

const tweetEntry = (id: string, extra: Record<string, unknown> = {}) => ({
  content: {
    itemContent: {
      tweet_results: {
        result: {
          rest_id: id,
          core: { user_results: { result: { core: { screen_name: `user${id}`, name: `User ${id}` } } } },
          details: { full_text: `text ${id}`, created_at_ms: Date.UTC(2026, 11, 21, 20, 31, 59) },
          counts: { favorite_count: 3, retweet_count: 2, reply_count: 1 },
          ...extra,
        },
      },
    },
  },
});

const html = (body: string) => ({ ok: true, status: 200, text: async () => body });
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const failure = (status: number, body: string) => ({ ok: false, status, text: async () => body });

function clientWithResponses(...responses: unknown[]) {
  const mockFetch = vi.fn();
  for (const response of responses) mockFetch.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', mockFetch);
  const requestVariables = (call: number) =>
    JSON.parse(new URL(mockFetch.mock.calls[call][0]).searchParams.get('variables') ?? '{}');
  return { client: new TwitterClient({ cookies, pageDelayMs: 0 }), mockFetch, requestVariables };
}

afterEach(() => vi.unstubAllGlobals());

describe('search', () => {
  it('encodes the query in the page URL and maps results', async () => {
    const { client, mockFetch, requestVariables } = clientWithResponses(
      html(pageHtml('SearchByRawQuery', { rawQuery: 'say "hi" & bye', count: 20 })),
      json({
        data: {
          search_by_raw_query: {
            search_timeline: { timeline: { instructions: [{ entries: [tweetEntry('7')] }] } },
          },
        },
      }),
    );
    const result = await client.search('say "hi" & bye', 3);

    expect(new URL(mockFetch.mock.calls[0][0]).searchParams.get('q')).toBe('say "hi" & bye');
    expect(requestVariables(1)).toMatchObject({ rawQuery: 'say "hi" & bye', count: 3 });
    expect(result.tweets?.[0].id).toBe('7');
  });
});

describe('getReplies', () => {
  it('includes replies nested in conversation modules', async () => {
    const reply = tweetEntry('2', { reply_to_results: { rest_id: '1' } }).content;
    const { client } = clientWithResponses(
      json({
        data: {
          threaded_conversation_with_injections_v2: {
            instructions: [{ entries: [tweetEntry('1'), { content: { items: [{ item: reply }] } }] }],
          },
        },
      }),
    );
    expect((await client.getReplies('1')).tweets?.map((t) => t.id)).toEqual(['2']);
  });
});

describe('getCurrentUser', () => {
  it('reads the viewer from the new web client page', async () => {
    const notFound = failure(404, '');
    const { client } = clientWithResponses(
      notFound,
      notFound,
      notFound,
      notFound,
      html(
        String.raw`{"viewerId":"42","viewerScreenName":"me"} "{\"name\":\"Other\",\"screen_name\":\"other\"},{\"name\":\"My Name\",\"screen_name\":\"me\"}"`,
      ),
    );
    expect((await client.getCurrentUser()).user).toEqual({ id: '42', username: 'me', name: 'My Name' });
  });
});
