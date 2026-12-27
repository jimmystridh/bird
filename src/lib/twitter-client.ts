/**
 * Twitter GraphQL API client for posting tweets and replies
 */

import type { TwitterCookies } from './cookies.js';
import queryIds from './query-ids.json' with { type: 'json' };

const TWITTER_API_BASE = 'https://x.com/i/api/graphql';

// Query IDs rotate frequently; the values in query-ids.json are refreshed by
// scripts/update-query-ids.ts. The fallback values keep the client usable if
// the file is missing or incomplete.
const FALLBACK_QUERY_IDS = {
  CreateTweet: 'l4hk8uVGvR-a8kzQ4nOhPA',
  CreateRetweet: 'mbRO74GrOvSfRcJnlMapnQ',
  FavoriteTweet: 'lI07N6Otwv1PhnEgXILM7A',
  TweetDetail: 'lAupyVZsL-_LtGuRfwzAaQ',
} as const;

type OperationName = keyof typeof FALLBACK_QUERY_IDS;

const QUERY_IDS: Record<OperationName, string> = {
  ...FALLBACK_QUERY_IDS,
  ...(queryIds as Partial<Record<OperationName, string>>),
};

type GraphqlUser = {
  core?: { screen_name?: string; name?: string };
  legacy?: { screen_name?: string; name?: string };
};

type GraphqlTweetResult = {
  rest_id?: string;
  tweet?: GraphqlTweetResult;
  legacy?: {
    full_text?: string;
    created_at?: string;
    reply_count?: number;
    retweet_count?: number;
    favorite_count?: number;
    conversation_id_str?: string;
    in_reply_to_status_id_str?: string | null;
    lang?: string;
  };
  details?: { full_text?: string; created_at_ms?: number };
  counts?: { reply_count?: number; retweet_count?: number; favorite_count?: number };
  note_tweet?: { note_tweet_results?: { result?: { text?: string } } };
  reply_to_results?: { rest_id?: string };
  grok_translated_post_with_availability?: { data?: { translation?: string } };
  core?: { user_results?: { result?: GraphqlUser } };
};

type TimelineItemContent = { tweet_results?: { result?: GraphqlTweetResult } };

type TimelineInstruction = {
  entries?: Array<{
    content?: {
      itemContent?: TimelineItemContent;
      items?: Array<{ item?: { itemContent?: TimelineItemContent } }>;
      cursor_type?: string;
      value?: string;
    };
  }>;
};

type Timeline = { instructions?: TimelineInstruction[] };

type TimelineResponse = {
  data?: {
    bookmark_timeline_v2?: { timeline?: Timeline };
    search_by_raw_query?: { search_timeline?: { timeline?: Timeline } };
  };
  errors?: Array<{ message: string }>;
};

type PageQuery = { queryId: string; variables: Record<string, unknown> };

type TimelineSource = {
  pageUrl: string;
  operation: string;
  selectTimeline: (data: TimelineResponse['data']) => Timeline | undefined;
};

const GROK_TRANSLATION_URL = 'https://x.com/i/api/2/grok/translation.json';
const TRANSLATION_ATTEMPTS = 2;
const TRANSLATION_CONCURRENCY = 4;
const UNTRANSLATED_LANGUAGES = new Set(['en', 'sv']);
// X tags posts without real text (only links, media, emoji...) with these or ISO 639 private-use codes
const NON_LANGUAGE_CODE = /^(und|zxx|art|q[a-t][a-z])$/;

export function needsTranslation({ lang, originalText }: Pick<TweetData, 'lang' | 'originalText'>): boolean {
  return originalText === undefined && !!lang && !UNTRANSLATED_LANGUAGES.has(lang) && !NON_LANGUAGE_CODE.test(lang);
}

const MAX_PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 15_000;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function toTwitterDate(epochMs: number): string {
  const [weekday, day, month, year, time] = new Date(epochMs).toUTCString().replace(',', '').split(' ');
  return `${weekday} ${month} ${day} ${time} +0000 ${year}`;
}

export interface TweetResult {
  success: boolean;
  tweetId?: string;
  error?: string;
}

export interface TweetData {
  id: string;
  text: string;
  author: {
    username: string;
    name: string;
  };
  createdAt?: string;
  replyCount?: number;
  retweetCount?: number;
  likeCount?: number;
  conversationId?: string;
  inReplyToStatusId?: string;
  lang?: string;
  /** Set when `text` is an English translation */
  originalText?: string;
}

export interface GetTweetResult {
  success: boolean;
  tweet?: TweetData;
  error?: string;
}

export interface SearchResult {
  success: boolean;
  tweets?: TweetData[];
  /** Set when pagination stopped early and `tweets` is only part of the result */
  warning?: string;
  error?: string;
}

export interface CurrentUserResult {
  success: boolean;
  user?: {
    id: string;
    username: string;
    name: string;
  };
  error?: string;
}

export interface TwitterClientOptions {
  cookies: TwitterCookies;
  userAgent?: string;
  pageDelayMs?: number;
}

interface CreateTweetResponse {
  data?: {
    create_tweet?: {
      tweet_results?: {
        result?: {
          rest_id?: string;
          legacy?: {
            full_text?: string;
          };
        };
      };
    };
  };
  errors?: Array<{ message: string; code?: number }>;
}

export class TwitterClient {
  private authToken: string;
  private ct0: string;
  private userAgent: string;
  private pageDelayMs: number;

  constructor(options: TwitterClientOptions) {
    if (!options.cookies.authToken || !options.cookies.ct0) {
      throw new Error('Both authToken and ct0 cookies are required');
    }
    this.authToken = options.cookies.authToken;
    this.ct0 = options.cookies.ct0;
    this.pageDelayMs = options.pageDelayMs ?? 500;
    this.userAgent =
      options.userAgent ||
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  }

  private findTweetInInstructions(
    instructions:
      | Array<{
          entries?: Array<{
            content?: {
              itemContent?: {
                tweet_results?: {
                  result?: {
                    rest_id?: string;
                    legacy?: {
                      full_text?: string;
                      created_at?: string;
                      reply_count?: number;
                      retweet_count?: number;
                      favorite_count?: number;
                    };
                    core?: {
                      user_results?: {
                        result?: {
                          legacy?: {
                            screen_name?: string;
                            name?: string;
                          };
                        };
                      };
                    };
                  };
                };
              };
            };
          }>;
        }>
      | undefined,
    tweetId: string,
  ) {
    if (!instructions) return undefined;

    for (const instruction of instructions) {
      for (const entry of instruction.entries || []) {
        const result = entry.content?.itemContent?.tweet_results?.result;
        if (result?.rest_id === tweetId) {
          return result;
        }
      }
    }

    return undefined;
  }

  private getHeaders(): Record<string, string> {
    return {
      authorization:
        'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      'content-type': 'application/json',
      'x-csrf-token': this.ct0,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': 'en',
      cookie: `auth_token=${this.authToken}; ct0=${this.ct0}`,
      'user-agent': this.userAgent,
      origin: 'https://x.com',
      referer: 'https://x.com/',
    };
  }

  private mapTweetResult(wrapped: GraphqlTweetResult | undefined): TweetData | undefined {
    const result = wrapped?.tweet ?? wrapped;
    const user = result?.core?.user_results?.result;
    const username = user?.core?.screen_name ?? user?.legacy?.screen_name;
    if (!result || !username || !(result.legacy || result.details)) return undefined;

    const { legacy, details, counts } = result;
    const lang = legacy?.lang;
    const text = result.note_tweet?.note_tweet_results?.result?.text ?? details?.full_text ?? legacy?.full_text ?? '';
    const translation = needsTranslation({ lang })
      ? result.grok_translated_post_with_availability?.data?.translation
      : undefined;
    return {
      id: result.rest_id || '',
      text: translation || text,
      ...(translation ? { originalText: text } : {}),
      lang,
      createdAt: details?.created_at_ms ? toTwitterDate(details.created_at_ms) : legacy?.created_at,
      replyCount: counts?.reply_count ?? legacy?.reply_count,
      retweetCount: counts?.retweet_count ?? legacy?.retweet_count,
      likeCount: counts?.favorite_count ?? legacy?.favorite_count,
      conversationId: legacy?.conversation_id_str,
      inReplyToStatusId: result.reply_to_results?.rest_id ?? legacy?.in_reply_to_status_id_str ?? undefined,
      author: { username, name: user?.core?.name || user?.legacy?.name || username },
    };
  }

  private parseTweetsFromInstructions(instructions: TimelineInstruction[] | undefined): TweetData[] {
    const tweets = new Map<string, TweetData>();
    for (const entry of (instructions ?? []).flatMap((instruction) => instruction.entries ?? [])) {
      const contents = [entry.content?.itemContent, ...(entry.content?.items ?? []).map((i) => i.item?.itemContent)];
      for (const content of contents) {
        const mapped = this.mapTweetResult(content?.tweet_results?.result);
        if (mapped && !tweets.has(mapped.id)) tweets.set(mapped.id, mapped);
      }
    }
    return [...tweets.values()];
  }

  /**
   * X embeds the query ID and variables of a page's timeline in its HTML.
   * Reading them there keeps us working when X rotates query IDs.
   */
  private async discoverPageQuery(pageUrl: string, operation: string): Promise<PageQuery> {
    const response = await fetch(pageUrl, {
      headers: { cookie: `auth_token=${this.authToken}; ct0=${this.ct0}`, 'user-agent': this.userAgent },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} loading ${pageUrl}`);

    const html = await response.text();
    const match = html.match(new RegExp(`key:"([\\w-]{22})(\\{(?:[^"\\\\]|\\\\.)*\\})",name:"${operation}"`));
    if (!match) {
      throw new Error(
        html.includes('entry-client-logged-out')
          ? 'Not logged in to x.com; the session cookies may have expired'
          : `Could not find the ${operation} query on ${pageUrl}; X may have changed its web client`,
      );
    }
    return { queryId: match[1], variables: JSON.parse(JSON.parse(`"${match[2]}"`)) };
  }

  /** Translates posts that X did not already send a translation for; failures keep the original text */
  private async translateRemaining(tweets: TweetData[]): Promise<void> {
    for (let attempt = 0; attempt < TRANSLATION_ATTEMPTS; attempt++) {
      const pending = tweets.filter(needsTranslation);
      if (pending.length === 0) return;
      if (attempt > 0) await sleep(this.pageDelayMs);
      for (let i = 0; i < pending.length; i += TRANSLATION_CONCURRENCY) {
        const batch = pending.slice(i, i + TRANSLATION_CONCURRENCY);
        const statuses = await Promise.all(batch.map((tweet) => this.translate(tweet)));
        if (statuses.includes(429)) return;
      }
    }
  }

  private async translate(tweet: TweetData): Promise<number | undefined> {
    try {
      const response = await fetch(GROK_TRANSLATION_URL, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify({ content_type: 'POST', id: tweet.id, dst_lang: 'en' }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return response.status;
      const { result } = (await response.json()) as { result?: { text?: string } };
      if (result?.text) {
        tweet.originalText = tweet.text;
        tweet.text = result.text;
      }
      return response.status;
    } catch {
      return undefined;
    }
  }

  private async fetchTimeline(source: TimelineSource, limit: number): Promise<SearchResult> {
    const result = await this.fetchTimelinePages(source, limit);
    await this.translateRemaining(result.tweets ?? []);
    return result;
  }

  private async fetchTimelinePages(source: TimelineSource, limit: number): Promise<SearchResult> {
    const tweets = new Map<string, TweetData>();
    try {
      const { queryId, variables } = await this.discoverPageQuery(source.pageUrl, source.operation);
      let cursor: string | null = null;

      while (tweets.size < limit) {
        const count = Math.min(MAX_PAGE_SIZE, limit - tweets.size);
        const params = new URLSearchParams({ variables: JSON.stringify({ ...variables, count, cursor }) });
        const response = await fetch(`${TWITTER_API_BASE}/${queryId}/${source.operation}?${params}`, {
          headers: this.getHeaders(),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
        }

        const body = (await response.json()) as TimelineResponse;
        const timeline = source.selectTimeline(body.data);
        if (!timeline) {
          throw new Error(
            body.errors?.map((e) => e.message).join(', ') || `No timeline in ${source.operation} response`,
          );
        }

        const pageTweets = this.parseTweetsFromInstructions(timeline.instructions);
        for (const tweet of pageTweets) tweets.set(tweet.id, tweet);

        const nextCursor = timeline.instructions
          ?.flatMap((instruction) => instruction.entries ?? [])
          .find((entry) => entry.content?.cursor_type === 'Bottom')?.content?.value;
        if (pageTweets.length === 0 || !nextCursor || nextCursor === cursor) break;
        cursor = nextCursor;
        if (tweets.size < limit) await sleep(this.pageDelayMs);
      }
    } catch (error) {
      if (tweets.size === 0) return { success: false, error: errorMessage(error) };
      return { success: true, tweets: [...tweets.values()], warning: errorMessage(error) };
    }
    return { success: true, tweets: [...tweets.values()].slice(0, limit) };
  }

  private async fetchTweetDetail(tweetId: string): Promise<
    | {
        success: true;
        data: {
          tweetResult?: { result?: GraphqlTweetResult };
          threaded_conversation_with_injections_v2?: {
            instructions?: Array<{
              entries?: Array<{
                content?: {
                  itemContent?: {
                    tweet_results?: {
                      result?: GraphqlTweetResult;
                    };
                  };
                };
              }>;
            }>;
          };
        };
      }
    | { success: false; error: string }
  > {
    const variables = {
      focalTweetId: tweetId,
      with_rux_injections: false,
      rankingMode: 'Relevance',
      includePromotedContent: true,
      withCommunity: true,
      withQuickPromoteEligibilityTweetFields: true,
      withBirdwatchNotes: true,
      withVoice: true,
    };

    const features = {
      rweb_tipjar_consumption_enabled: true,
      responsive_web_graphql_exclude_directive_enabled: true,
      verified_phone_label_enabled: false,
      creator_subscriptions_tweet_preview_api_enabled: true,
      responsive_web_graphql_timeline_navigation_enabled: true,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      communities_web_enable_tweet_community_results_fetch: true,
      c9s_tweet_anatomy_moderator_badge_enabled: true,
      articles_preview_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: true,
      tweet_awards_web_tipping_enabled: false,
      creator_subscriptions_quote_tweet_preview_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      rweb_video_timestamps_enabled: true,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      responsive_web_enhance_cards_enabled: false,
    };

    const params = new URLSearchParams({
      variables: JSON.stringify(variables),
      features: JSON.stringify(features),
    });

    const url = `${TWITTER_API_BASE}/${QUERY_IDS.TweetDetail}/TweetDetail?${params}`;

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: this.getHeaders(),
      });

      if (!response.ok) {
        const text = await response.text();
        return { success: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
      }

      const data = (await response.json()) as {
        data?: {
          tweetResult?: { result?: GraphqlTweetResult };
          threaded_conversation_with_injections_v2?: {
            instructions?: Array<{
              entries?: Array<{
                content?: {
                  itemContent?: {
                    tweet_results?: {
                      result?: GraphqlTweetResult;
                    };
                  };
                };
              }>;
            }>;
          };
        };
        errors?: Array<{ message: string; code?: number }>;
      };

      if (data.errors && data.errors.length > 0) {
        return { success: false, error: data.errors.map((e) => e.message).join(', ') };
      }

      return { success: true, data: data.data ?? {} };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Get tweet details by ID
   */
  async getTweet(tweetId: string): Promise<GetTweetResult> {
    const response = await this.fetchTweetDetail(tweetId);
    if (!response.success) {
      return response;
    }

    const tweetResult =
      (response.data.tweetResult as { result?: GraphqlTweetResult } | undefined)?.result ??
      this.findTweetInInstructions(
        response.data.threaded_conversation_with_injections_v2?.instructions as
          | Array<{
              entries?: Array<{
                content?: {
                  itemContent?: {
                    tweet_results?: {
                      result?: GraphqlTweetResult;
                    };
                  };
                };
              }>;
            }>
          | undefined,
        tweetId,
      );

    const mapped = this.mapTweetResult(tweetResult);
    if (mapped) {
      return { success: true, tweet: mapped };
    }
    return { success: false, error: 'Tweet not found in response' };
  }

  /**
   * Post a new tweet
   */
  async tweet(text: string): Promise<TweetResult> {
    const variables = {
      tweet_text: text,
      dark_request: false,
      media: {
        media_entities: [],
        possibly_sensitive: false,
      },
      semantic_annotation_ids: [],
    };

    const features = {
      premium_content_api_read_enabled: false,
      communities_web_enable_tweet_community_results_fetch: true,
      c9s_tweet_anatomy_moderator_badge_enabled: true,
      responsive_web_grok_analyze_button_fetch_trends_enabled: false,
      responsive_web_grok_analyze_post_followups_enabled: false,
      responsive_web_jetfuel_frame: true,
      responsive_web_grok_share_attachment_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: true,
      tweet_awards_web_tipping_enabled: false,
      responsive_web_grok_show_grok_translated_post: false,
      responsive_web_grok_analysis_button_from_backend: true,
      creator_subscriptions_quote_tweet_preview_enabled: false,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      profile_label_improvements_pcf_label_in_post_enabled: true,
      responsive_web_profile_redirect_enabled: false,
      rweb_tipjar_consumption_enabled: true,
      verified_phone_label_enabled: false,
      articles_preview_enabled: true,
      responsive_web_grok_community_note_auto_translation_is_enabled: false,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      responsive_web_grok_image_annotation_enabled: true,
      responsive_web_grok_imagine_annotation_enabled: true,
      responsive_web_graphql_timeline_navigation_enabled: true,
      responsive_web_enhance_cards_enabled: false,
    };

    return this.createTweet(variables, features);
  }

  /**
   * Reply to an existing tweet
   */
  async reply(text: string, replyToTweetId: string): Promise<TweetResult> {
    const variables = {
      tweet_text: text,
      reply: {
        in_reply_to_tweet_id: replyToTweetId,
        exclude_reply_user_ids: [],
      },
      dark_request: false,
      media: {
        media_entities: [],
        possibly_sensitive: false,
      },
      semantic_annotation_ids: [],
    };

    const features = {
      premium_content_api_read_enabled: false,
      communities_web_enable_tweet_community_results_fetch: true,
      c9s_tweet_anatomy_moderator_badge_enabled: true,
      responsive_web_grok_analyze_button_fetch_trends_enabled: false,
      responsive_web_grok_analyze_post_followups_enabled: false,
      responsive_web_jetfuel_frame: true,
      responsive_web_grok_share_attachment_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: true,
      tweet_awards_web_tipping_enabled: false,
      responsive_web_grok_show_grok_translated_post: false,
      responsive_web_grok_analysis_button_from_backend: true,
      creator_subscriptions_quote_tweet_preview_enabled: false,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: true,
      profile_label_improvements_pcf_label_in_post_enabled: true,
      responsive_web_profile_redirect_enabled: false,
      rweb_tipjar_consumption_enabled: true,
      verified_phone_label_enabled: false,
      articles_preview_enabled: true,
      responsive_web_grok_community_note_auto_translation_is_enabled: false,
      responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      responsive_web_grok_image_annotation_enabled: true,
      responsive_web_grok_imagine_annotation_enabled: true,
      responsive_web_graphql_timeline_navigation_enabled: true,
      responsive_web_enhance_cards_enabled: false,
    };

    return this.createTweet(variables, features);
  }

  private async createTweet(
    variables: Record<string, unknown>,
    features: Record<string, boolean>,
  ): Promise<TweetResult> {
    const url = `${TWITTER_API_BASE}/${QUERY_IDS.CreateTweet}/CreateTweet`;

    const body = JSON.stringify({
      variables,
      features,
      queryId: QUERY_IDS.CreateTweet,
    });

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: this.getHeaders(),
        body,
      });

      if (!response.ok) {
        const text = await response.text();
        return {
          success: false,
          error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
        };
      }

      const data = (await response.json()) as CreateTweetResponse;

      if (data.errors && data.errors.length > 0) {
        return {
          success: false,
          error: data.errors.map((e) => e.message).join(', '),
        };
      }

      const tweetId = data.data?.create_tweet?.tweet_results?.result?.rest_id;
      if (tweetId) {
        return {
          success: true,
          tweetId,
        };
      }

      return {
        success: false,
        error: 'Tweet created but no ID returned',
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Search for tweets matching a query
   */
  async search(query: string, count = 20): Promise<SearchResult> {
    const params = new URLSearchParams({ q: query, src: 'typed_query', f: 'live' });
    return this.fetchTimeline(
      {
        pageUrl: `https://x.com/search?${params}`,
        operation: 'SearchByRawQuery',
        selectTimeline: (data) => data?.search_by_raw_query?.search_timeline?.timeline,
      },
      count,
    );
  }

  /**
   * Fetch the logged-in account's bookmarks, newest bookmark first
   */
  async getBookmarks(count = 20): Promise<SearchResult> {
    return this.fetchTimeline(
      {
        pageUrl: 'https://x.com/i/history',
        operation: 'BookmarkTimeline',
        selectTimeline: (data) => data?.bookmark_timeline_v2?.timeline,
      },
      count,
    );
  }

  /**
   * Fetch the account associated with the current cookies
   */
  async getCurrentUser(): Promise<CurrentUserResult> {
    const candidateUrls = [
      'https://x.com/i/api/account/settings.json',
      'https://api.twitter.com/1.1/account/settings.json',
      'https://x.com/i/api/account/verify_credentials.json?skip_status=true&include_entities=false',
      'https://api.twitter.com/1.1/account/verify_credentials.json?skip_status=true&include_entities=false',
    ];

    let lastError: string | undefined;

    for (const url of candidateUrls) {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: this.getHeaders(),
        });

        if (!response.ok) {
          const text = await response.text();
          lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
          continue;
        }

        // biome-ignore lint/suspicious/noExplicitAny: Twitter API response is dynamic here
        let data: any;
        try {
          data = await response.json();
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          continue;
        }

        const username =
          typeof data?.screen_name === 'string'
            ? data.screen_name
            : typeof data?.user?.screen_name === 'string'
              ? data.user.screen_name
              : null;

        const name =
          typeof data?.name === 'string'
            ? data.name
            : typeof data?.user?.name === 'string'
              ? data.user.name
              : (username ?? '');

        const userId =
          typeof data?.user_id === 'string'
            ? data.user_id
            : typeof data?.user_id_str === 'string'
              ? data.user_id_str
              : typeof data?.user?.id_str === 'string'
                ? data.user.id_str
                : typeof data?.user?.id === 'string'
                  ? data.user.id
                  : null;

        if (username && userId) {
          return {
            success: true,
            user: {
              id: userId,
              username,
              name: name || username,
            },
          };
        }

        lastError = 'Could not determine current user from response';
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    // Fallback: scrape the authenticated settings page (HTML) for screen_name/user_id
    const profilePages = ['https://x.com/settings/account', 'https://twitter.com/settings/account'];
    for (const page of profilePages) {
      try {
        const response = await fetch(page, {
          headers: {
            cookie: `auth_token=${this.authToken}; ct0=${this.ct0}`,
            'user-agent': this.userAgent,
          },
        });

        if (!response.ok) {
          lastError = `HTTP ${response.status} (settings page)`;
          continue;
        }

        const html = await response.text();
        const username = html.match(/"(?:viewerScreenName|screen_name)":"([^"]+)"/)?.[1];
        const userId = html.match(/"(?:viewerId|user_id)"\s*:\s*"(\d+)"/)?.[1];
        const name = html.match(
          new RegExp(`\\\\"name\\\\":\\\\"((?:(?!\\\\").)*)\\\\",\\\\"screen_name\\\\":\\\\"${username}\\\\"`),
        )?.[1];

        if (username && userId) {
          return {
            success: true,
            user: {
              id: userId,
              username,
              name: name || username,
            },
          };
        }

        lastError = 'Could not parse settings page for user info';
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    return {
      success: false,
      error: lastError ?? 'Unknown error fetching current user',
    };
  }

  /**
   * Get replies to a tweet by ID
   */
  async getReplies(tweetId: string): Promise<SearchResult> {
    const response = await this.fetchTweetDetail(tweetId);
    if (!response.success) return response;

    const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
    const tweets = this.parseTweetsFromInstructions(instructions);
    const replies = tweets.filter((tweet) => tweet.inReplyToStatusId === tweetId);

    return { success: true, tweets: replies };
  }

  /**
   * Get full conversation thread for a tweet ID
   */
  async getThread(tweetId: string): Promise<SearchResult> {
    const response = await this.fetchTweetDetail(tweetId);
    if (!response.success) return response;

    const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
    const tweets = this.parseTweetsFromInstructions(instructions);

    const target = tweets.find((t) => t.id === tweetId);
    const rootId = target?.conversationId || tweetId;
    const thread = tweets.filter((tweet) => tweet.conversationId === rootId);

    thread.sort((a, b) => {
      const aTime = a.createdAt ? Date.parse(a.createdAt) : 0;
      const bTime = b.createdAt ? Date.parse(b.createdAt) : 0;
      return aTime - bTime;
    });

    return { success: true, tweets: thread };
  }
}
