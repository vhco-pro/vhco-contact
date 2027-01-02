import type { Env } from './index';
import { json, readBody, RequestFailure, UUID } from './request';

const HOUR_MS = 60 * 60_000;
const CHANGES_PER_HOUR = 30;
const FEED_CHECK_MS = 60_000;
const ARTICLE = /^\/(?:blog|compare)\/[a-z0-9][a-z0-9-]{0,119}$/;

/** Counts the changes of each network in memory. A restart forgets them, so they are never written. */
export class ChangeLimit {
  readonly #networks = new Map<string, { since: number; changes: number }>();

  /** Records a change, or returns the seconds to wait. */
  take(network: string): number {
    const now = Date.now();
    for (const [key, { since }] of this.#networks) if (since <= now - HOUR_MS) this.#networks.delete(key);
    const used = this.#networks.get(network) ?? { since: now, changes: 0 };
    if (used.changes >= CHANGES_PER_HOUR) return Math.ceil((used.since + HOUR_MS - now) / 1000);
    used.changes++;
    this.#networks.set(network, used);
    return 0;
  }
}

let published = { origin: '', checked: 0, articles: new Set<string>() };

/** The site's article feed is the list of what may be cheered. While it cannot be read, the last list counts. */
async function isPublished(article: string, origin: string): Promise<boolean> {
  if (published.origin !== origin || published.checked <= Date.now() - FEED_CHECK_MS) {
    let articles = published.origin === origin ? published.articles : new Set<string>();
    try {
      const response = await fetch(`${origin}/blog/feed.xml`, { signal: AbortSignal.timeout(5_000) });
      if (response.ok) {
        const addresses = (await response.text()).matchAll(/<entry>\s*<id>([^<]+)<\/id>/g);
        articles = new Set(Array.from(addresses, match => match[1] ?? ''));
      }
    } catch {
      // The site is briefly unreachable: keep the articles that are already known.
    }
    published = { origin, checked: Date.now(), articles };
  }
  return published.articles.has(origin + article);
}

/** A visitor with IPv6 has a whole /64 network, so the limit applies to that. */
export function networkOf(address: string): string {
  if (!address.includes(':')) return address;
  const [head = '', tail] = address.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(':') : [];
    groups.push(...Array<string>(Math.max(0, 8 - groups.length - last.length)).fill('0'), ...last);
  }
  return groups.slice(0, 4).join(':');
}

async function readChange(request: Request): Promise<{ article: string; id: string; cheer: boolean }> {
  const input = await readBody(request);
  if (typeof input !== 'object' || input === null || Object.keys(input).length !== 3
    || !('article' in input) || typeof input.article !== 'string' || !ARTICLE.test(input.article)
    || !('id' in input) || typeof input.id !== 'string' || !UUID.test(input.id)
    || !('cheer' in input) || typeof input.cheer !== 'boolean') {
    throw new RequestFailure(422, 'invalid_request');
  }
  return { article: input.article, id: input.id.toLowerCase(), cheer: input.cheer };
}

/** Answers /api/cheers: GET reads the count of an article, POST gives a cheer or takes it back. */
export async function answerCheers(request: Request, url: URL, env: Env, networkKey: () => Promise<string>): Promise<Response> {
  const store = env.SUBMISSIONS.get(env.SUBMISSIONS.idFromName('cheers'));
  if (request.method === 'GET') {
    const [article, ...rest] = url.searchParams.getAll('article');
    if (!article || rest.length || !ARTICLE.test(article)) return json(404, 'not_found');
    return json(200, 'ok', {}, { count: await store.cheers(article) });
  }
  if (request.method !== 'POST') return json(405, 'method_not_allowed', { Allow: 'GET, POST' });
  if (request.headers.get('Origin') !== url.origin) return json(403, 'origin_rejected');
  const { article, id, cheer } = await readChange(request);
  const network = await networkKey();
  // Taking a cheer back always works, also when its article has gone.
  if (cheer && !await isPublished(article, url.origin)) return json(404, 'not_found');
  const result = await store.changeCheer(article, id, cheer, network);
  if (result.retryAfter) return json(429, 'rate_limited', { 'Retry-After': String(result.retryAfter) });
  return json(200, 'ok', {}, { count: result.count });
}
