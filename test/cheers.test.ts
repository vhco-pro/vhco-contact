import { evictAllDurableObjects, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { testEnvironment } from './fixtures';

const origin = 'https://stackweaver.sh';
const article = '/blog/first';
const feed = `<feed><id>${origin}/blog</id><entry><id>${origin}${article}</id></entry><entry>\n  <id>${origin}/compare/awx</id></entry></feed>`;
let day = 0;
let bindings: ReturnType<typeof testEnvironment>;

beforeEach(() => {
  // The list of articles is held for a minute, so every test starts on a day of its own.
  vi.setSystemTime(Date.now() + ++day * 24 * 60 * 60_000);
  bindings = { ...testEnvironment(), SITE_ORIGIN: origin, SITE_PROFILE: 'stackweaver' };
  bindings.verify.mockImplementation(() => Promise.resolve(new Response(feed)));
});

function send(body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`${origin}/api/cheers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '192.0.2.10', ...headers },
    body: JSON.stringify(body),
  }), bindings);
}
const change = (cheer: boolean, id: string = crypto.randomUUID(), name = article, headers = {}) => send({ article: name, id, cheer }, headers);
const read = (query = `?article=${article}`) => worker.fetch(new Request(`${origin}/api/cheers${query}`), bindings);
const count = async (response: Response) => { expect(response.status).toBe(200); return (await response.json<{ count: number }>()).count; };

describe('article cheers', () => {
  it('counts one cheer per id and takes it back', async () => {
    const id = crypto.randomUUID();
    expect(await count(await read())).toBe(0);
    expect(await count(await change(true, id))).toBe(1);
    expect(await count(await change(true, id.toUpperCase()))).toBe(1);
    expect(await count(await change(true))).toBe(2);
    expect(await count(await read('?article=/compare/awx'))).toBe(0);
    expect(await count(await change(false, id))).toBe(1);
    expect(await count(await change(false, id))).toBe(1);
    const response = await read();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
  });

  it('keeps the count when the object restarts', async () => {
    await change(true);
    await evictAllDurableObjects();
    expect(await count(await read())).toBe(1);
  });

  it('stores the article and the random id, and nothing about the visitor', async () => {
    const id = crypto.randomUUID();
    await change(true, id);
    const stub = bindings.SUBMISSIONS.get(bindings.SUBMISSIONS.idFromName('cheers'));
    const [rows, submissions] = await runInDurableObject(stub, (_instance, state) => [
      state.storage.sql.exec('SELECT * FROM cheers').toArray(), state.storage.sql.exec('SELECT * FROM submissions').toArray(),
    ]);
    expect(rows).toEqual([{ article, id }]);
    expect(submissions).toEqual([]);
  });

  it('accepts the articles of the published feed only', async () => {
    for (const name of ['/blog/draft', '/compare/made-up']) expect((await change(true, undefined, name)).status).toBe(404);
    vi.setSystemTime(Date.now() + 60_000);
    bindings.verify.mockImplementation(() => Promise.resolve(new Response(feed.replace('/blog/first', '/blog/draft'))));
    expect(await count(await change(true, undefined, '/blog/draft'))).toBe(1);
  });

  it('reads the feed once a minute', async () => {
    await change(true);
    await change(true);
    expect(bindings.verify).toHaveBeenCalledExactlyOnceWith(`${origin}/blog/feed.xml`, expect.anything());
  });

  it.each([
    ['an error', () => Promise.resolve(new Response('unavailable', { status: 503 }))],
    ['no answer', () => Promise.reject(new Error('timeout'))],
  ])('keeps the articles it knows when the feed gives %s', async (_name, answer) => {
    const id = crypto.randomUUID();
    await change(true, id);
    vi.setSystemTime(Date.now() + 60_000);
    bindings.verify.mockImplementation(answer);
    expect(await count(await change(true))).toBe(2);
    expect((await change(true, undefined, '/blog/new')).status).toBe(404);
    expect(await count(await read())).toBe(2);
    expect(await count(await change(false, id))).toBe(1);
  });

  it('limits the changes of one network for an hour, and the next network not', async () => {
    const address = (host: string) => ({ 'CF-Connecting-IP': `2001:db8:1:1::${host}` });
    const responses = [];
    for (let i = 0; i < 31; i++) responses.push((await change(true, undefined, article, address(String(i + 1)))).status);
    expect(responses.filter(status => status === 200)).toHaveLength(30);
    const limited = await change(true, undefined, article, address('ffff'));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('3600');
    expect(await count(await change(true, undefined, article, { 'CF-Connecting-IP': '2001:db8:1:2::1' }))).toBe(31);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect(await count(await change(true, undefined, article, address('1')))).toBe(32);
  });

  it.each([
    ['another origin', { Origin: 'https://other.example' }, 403],
    ['no visitor address', { 'CF-Connecting-IP': '' }, 403],
    ['a form', { 'Content-Type': 'text/plain' }, 415],
  ])('refuses %s', async (_name, headers, status) => {
    expect((await change(true, undefined, article, headers)).status).toBe(status);
    expect(await count(await read())).toBe(0);
  });

  it.each([
    [null], [{}], [{ article, id: 'not-a-uuid', cheer: true }], [{ article, id: crypto.randomUUID(), cheer: 'yes' }],
    [{ article: '/docs/guide', id: crypto.randomUUID(), cheer: true }], [{ article, id: crypto.randomUUID(), cheer: true, name: 'x' }],
  ])('refuses the malformed body %j', async body => {
    expect((await send(body)).status).toBe(422);
  });

  it('refuses other methods and addresses', async () => {
    expect((await read('')).status).toBe(404);
    expect((await read(`?article=${article}&article=${article}`)).status).toBe(404);
    expect((await read('?article=/blog/../etc')).status).toBe(404);
    const response = await worker.fetch(new Request(`${origin}/api/cheers`, { method: 'PUT' }), bindings);
    expect([response.status, response.headers.get('Allow')]).toEqual([405, 'GET, POST']);
  });

  it('is unavailable without its key, and absent from the other site', async () => {
    expect((await worker.fetch(new Request(`${origin}/api/cheers?article=${article}`), { ...bindings, HMAC_SECRET: '' })).status).toBe(503);
    const other = { ...bindings, SITE_ORIGIN: 'https://vhco.pro', SITE_PROFILE: 'vitepress' };
    expect((await worker.fetch(new Request(`https://vhco.pro/api/cheers?article=${article}`), other)).status).toBe(404);
  });
});
