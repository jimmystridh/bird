#!/usr/bin/env tsx
/**
 * Fetches current Twitter/X GraphQL query IDs from the X Pro client bundles and
 * updates src/lib/query-ids.json. Inspired by Sweetistics' extractor.
 *
 * x.com itself now ships a Relay client whose query IDs return a different
 * response shape. X Pro still uses the operations bird is built on, but only
 * serves its bundles to logged-in users, so this needs your x.com cookies.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveCredentials } from '../src/lib/cookies.js';

const TARGET_OPERATIONS = [
  'CreateTweet',
  'CreateRetweet',
  'FavoriteTweet',
  'TweetDetail',
] as const;

type OperationName = (typeof TARGET_OPERATIONS)[number];

const DISCOVERY_PAGE = 'https://pro.x.com/';

const BUNDLE_URL_REGEX = /https:\/\/abs\.twimg\.com\/gryphon-client\/client-web\/[A-Za-z0-9./-]+\.js/g;

// Must match adjacent fields only: a looser gap pairs a name with the next operation's ID.
const OPERATION_REGEX = /queryId:\s*["']([\w-]+)["'],\s*operationName:\s*["'](\w+)["']/g;

const QUERY_IDS_PATH = path.resolve(process.cwd(), 'src/lib/query-ids.json');
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

interface DiscoveredOperation {
  queryId: string;
  bundle: string;
}

async function readExistingIds(): Promise<Record<OperationName, string>> {
  try {
    const contents = await fs.readFile(QUERY_IDS_PATH, 'utf8');
    const parsed = JSON.parse(contents) as Record<string, string>;
    const result: Partial<Record<OperationName, string>> = {};
    for (const op of TARGET_OPERATIONS) {
      if (typeof parsed[op] === 'string' && parsed[op].trim().length > 0) {
        result[op] = parsed[op].trim();
      }
    }
    return result as Record<OperationName, string>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[warn] Failed to read existing query IDs:', error);
    }
    return {} as Record<OperationName, string>;
  }
}

async function fetchText(url: string, extraHeaders: Record<string, string> = {}): Promise<string> {
  const response = await fetch(url, { headers: { ...HEADERS, ...extraHeaders } });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status} for ${url}: ${body.slice(0, 120)}`);
  }
  return response.text();
}

async function discoverBundles(): Promise<string[]> {
  const { cookies, warnings } = await resolveCredentials({});
  if (!cookies.authToken || !cookies.ct0) {
    throw new Error(`x.com cookies are required to load X Pro.\n${warnings.join('\n')}`);
  }

  const html = await fetchText(DISCOVERY_PAGE, { cookie: `auth_token=${cookies.authToken}; ct0=${cookies.ct0}` });
  const bundles = [...new Set(html.match(BUNDLE_URL_REGEX) ?? [])];
  if (bundles.length === 0) {
    throw new Error('No X Pro bundles discovered; you may be logged out, or the page layout may have changed.');
  }
  return bundles;
}

function extractOperations(
  bundleContents: string,
  bundleLabel: string,
  targets: Set<OperationName>,
  discovered: Map<OperationName, DiscoveredOperation>,
): void {
  for (const [, queryId, operationName] of bundleContents.matchAll(OPERATION_REGEX)) {
    const op = operationName as OperationName;
    if (targets.has(op) && !discovered.has(op)) {
      discovered.set(op, { queryId, bundle: bundleLabel });
    }
  }
}

async function fetchAndExtract(
  bundleUrls: string[],
  targets: Set<OperationName>,
): Promise<Map<OperationName, DiscoveredOperation>> {
  const discovered = new Map<OperationName, DiscoveredOperation>();
  const CONCURRENCY = 6;

  for (let i = 0; i < bundleUrls.length; i += CONCURRENCY) {
    const chunk = bundleUrls.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (url) => {
        if (discovered.size === targets.size) {
          return;
        }
        const label = url.split('/').at(-1) ?? url;
        try {
          const js = await fetchText(url);
          extractOperations(js, label, targets, discovered);
        } catch (error) {
          console.warn(`[warn] Failed to scan ${label}:`, error instanceof Error ? error.message : error);
        }
      }),
    );
    if (discovered.size === targets.size) {
      break;
    }
  }

  return discovered;
}

async function writeIds(ids: Record<OperationName, string>): Promise<void> {
  const ordered: Record<OperationName, string> = {} as Record<OperationName, string>;
  for (const op of TARGET_OPERATIONS) {
    if (ids[op]) {
      ordered[op] = ids[op];
    }
  }
  const json = `${JSON.stringify(ordered, null, 2)}\n`;
  await fs.mkdir(path.dirname(QUERY_IDS_PATH), { recursive: true });
  await fs.writeFile(QUERY_IDS_PATH, json, 'utf8');
}

async function main(): Promise<void> {
  console.log('[info] Discovering Twitter/X client bundles…');
  const bundleUrls = await discoverBundles();
  console.log(`[info] Found ${bundleUrls.length} bundles`);

  const targets = new Set<OperationName>(TARGET_OPERATIONS);
  const existing = await readExistingIds();

  const discovered = await fetchAndExtract(bundleUrls, targets);
  if (discovered.size === 0) {
    throw new Error('No query IDs discovered; extraction patterns may need an update.');
  }

  const nextIds: Record<OperationName, string> = { ...existing };
  for (const op of TARGET_OPERATIONS) {
    const found = discovered.get(op);
    if (found?.queryId) {
      nextIds[op] = found.queryId;
    }
  }

  await writeIds(nextIds);

  for (const op of TARGET_OPERATIONS) {
    const previous = existing[op];
    const current = nextIds[op];
    const source = discovered.get(op)?.bundle ?? 'existing file';
    if (previous && current && previous !== current) {
      console.log(`✅ ${op}: ${previous} → ${current} (${source})`);
    } else if (current) {
      console.log(`✅ ${op}: ${current} (${source})`);
    } else {
      console.warn(`⚠️  ${op}: not found (kept previous value if present)`);
    }
  }

  console.log(`[info] Updated ${QUERY_IDS_PATH}`);
}

main().catch((error) => {
  console.error('[error]', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
