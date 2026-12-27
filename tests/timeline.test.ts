import { afterEach, describe, expect, it, vi } from 'vitest';
import { needsTranslation, TwitterClient } from '../src/lib/twitter-client.js';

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
const bottomCursor = (value: string) => ({ content: { cursor_type: 'Bottom', value } });
const bookmarksPage = (...entries: unknown[]) => ({
  data: { bookmark_timeline_v2: { timeline: { instructions: [{ entries }] } } },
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

describe('getBookmarks', () => {
  const page = html(pageHtml('BookmarkTimeline', { flag: true, count: 20, cursor: null }));

  it('uses the query discovered on the page and maps tweets', async () => {
    const { client, mockFetch, requestVariables } = clientWithResponses(page, json(bookmarksPage(tweetEntry('1'))));
    const result = await client.getBookmarks(5);

    expect(mockFetch.mock.calls[1][0]).toContain(`/${QUERY_ID}/BookmarkTimeline?`);
    expect(requestVariables(1)).toEqual({ flag: true, count: 5, cursor: null });
    expect(result.tweets).toEqual([
      expect.objectContaining({
        id: '1',
        text: 'text 1',
        author: { username: 'user1', name: 'User 1' },
        createdAt: 'Mon Dec 21 20:31:59 +0000 2026',
        likeCount: 3,
      }),
    ]);
  });

  it('follows cursors until an empty page', async () => {
    const { client, requestVariables } = clientWithResponses(
      page,
      json(bookmarksPage(tweetEntry('1'), bottomCursor('next'))),
      json(bookmarksPage(tweetEntry('2'), bottomCursor('last'))),
      json(bookmarksPage(bottomCursor('last'))),
    );
    const result = await client.getBookmarks(Number.POSITIVE_INFINITY);

    expect(result.tweets?.map((t) => t.id)).toEqual(['1', '2']);
    expect(result.warning).toBeUndefined();
    expect(requestVariables(1).count).toBe(100);
    expect(requestVariables(2).cursor).toBe('next');
  });

  it('stops at the requested count', async () => {
    const { client, mockFetch } = clientWithResponses(
      page,
      json(bookmarksPage(tweetEntry('1'), tweetEntry('2'), tweetEntry('3'), bottomCursor('next'))),
    );
    expect((await client.getBookmarks(2)).tweets).toHaveLength(2);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps fetched tweets and warns when a later page fails', async () => {
    const { client } = clientWithResponses(
      page,
      json(bookmarksPage(tweetEntry('1'), bottomCursor('next'))),
      failure(429, 'Too many requests'),
    );
    const result = await client.getBookmarks(50);

    expect(result.success).toBe(true);
    expect(result.tweets).toHaveLength(1);
    expect(result.warning).toContain('HTTP 429');
  });

  it('reads long posts and visibility-wrapped tweets', async () => {
    const long = tweetEntry('1', { note_tweet: { note_tweet_results: { result: { text: 'the full long text' } } } });
    const inner = tweetEntry('2').content.itemContent.tweet_results.result;
    const wrapped = { content: { itemContent: { tweet_results: { result: { tweet: inner } } } } };
    const { client } = clientWithResponses(page, json(bookmarksPage(long, wrapped)));

    expect((await client.getBookmarks()).tweets?.map((t) => t.text)).toEqual(['the full long text', 'text 2']);
  });

  it('explains an expired session', async () => {
    const { client } = clientWithResponses(html('<script src="/entry-client-logged-out-1.js">'));
    const result = await client.getBookmarks();
    expect(result.success).toBe(false);
    expect(result.error).toContain('Not logged in');
  });

  it('reports when the query is missing from the page', async () => {
    const { client } = clientWithResponses(html('<html></html>'));
    expect((await client.getBookmarks()).error).toContain('Could not find the BookmarkTimeline query');
  });
});

describe('translation', () => {
  const page = html(pageHtml('BookmarkTimeline', {}));
  const inline = { grok_translated_post_with_availability: { data: { translation: 'translated' } } };

  it('uses the translation X includes and keeps the original', async () => {
    const { client, mockFetch } = clientWithResponses(
      page,
      json(bookmarksPage(tweetEntry('1', { legacy: { lang: 'ja' }, ...inline }))),
    );
    expect((await client.getBookmarks()).tweets?.[0]).toMatchObject({
      text: 'translated',
      originalText: 'text 1',
      lang: 'ja',
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['en', 'sv', 'zxx', 'qme', 'und'])('leaves %s posts untouched', async (lang) => {
    const { client, mockFetch } = clientWithResponses(
      page,
      json(bookmarksPage(tweetEntry('1', { legacy: { lang }, ...inline }))),
    );
    const tweet = (await client.getBookmarks()).tweets?.[0];
    expect(tweet?.text).toBe('text 1');
    expect(tweet?.originalText).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('requests a translation when X does not include one', async () => {
    const { client, mockFetch } = clientWithResponses(
      page,
      json(bookmarksPage(tweetEntry('1', { legacy: { lang: 'no' } }))),
      json({ result: { text: 'yep' } }),
    );
    expect((await client.getBookmarks()).tweets?.[0]).toMatchObject({ text: 'yep', originalText: 'text 1' });
    expect(JSON.parse(mockFetch.mock.calls[2][1].body)).toMatchObject({ id: '1', dst_lang: 'en' });
  });

  const foreignPost = json(bookmarksPage(tweetEntry('1', { legacy: { lang: 'da' } })));

  it('retries a failed translation once', async () => {
    const { client } = clientWithResponses(
      page,
      foreignPost,
      failure(500, ''),
      json({ result: { text: 'translated' } }),
    );
    expect((await client.getBookmarks()).tweets?.[0].text).toBe('translated');
  });

  it.each([
    ['repeated failures', [500, 500], 4],
    ['a rate limit without retrying', [429], 3],
  ])('keeps the original text after %s', async (_name, statuses, expectedCalls) => {
    const { client, mockFetch } = clientWithResponses(page, foreignPost, ...statuses.map((s) => failure(s, '')));
    const result = await client.getBookmarks();
    expect(result.success).toBe(true);
    expect(result.tweets?.[0].text).toBe('text 1');
    expect(result.tweets?.every(needsTranslation)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(expectedCalls);
  });
});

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
