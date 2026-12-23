'use strict';
/**
 * One address, two answers: a public page is HTML for a browser and its Markdown twin for a reader whose Accept
 * prefers Markdown (an agent fetcher sends `text/markdown, text/html;q=0.9, *\/*;q=0.8`). The HTML is
 * `public, max-age=60`, so it must say `Vary: Accept`, or a shared cache could hand the HTML to the agent or the
 * Markdown to a browser. The crawl files answer a Markdown-first reader as they answer a browser (plan card 37, SEARCH-02).
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const MARKDOWN_FIRST = 'text/markdown, text/html;q=0.9, */*;q=0.8';
const FILES = ['/robots.txt', '/llms.txt', '/llms-full.txt', '/sitemap.xml'];
const TWINNED = ['/', '/about', '/companion', '/updates'];
const varies = (h, field) => String(h.get('vary') || '').split(/,\s*/).some((v) => v === '*' || v.toLowerCase() === field.toLowerCase());

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const shop = await t.merchant({ name: 'Green Grocer', host: 'greengrocer.co.uk' });
    const sub = await t.submit(alice, { merchant_id: shop.id, code: 'VEG5', title: 'Five pounds off veg boxes' });
    assert.ok(sub.status < 300, sub.text.slice(0, 300));
    const pages = [...TWINNED, `/m/${shop.slug}`];

    await check('every public page says Vary: Accept on its HTML, next to Cookie and Authorization', async () => {
        for (const p of pages) {
            const r = await t.get(p, { headers: { accept: 'text/html' } });
            assert.strictEqual(r.status, 200, `${p} answers`);
            assert.match(r.headers.get('content-type') || '', /^text\/html/);
            assert.match(r.headers.get('cache-control') || '', /public/, `${p} is kept by shared caches`);
            assert.ok(varies(r.headers, 'Accept'), `${p}'s HTML says Vary: Accept (got "${r.headers.get('vary')}")`);
            assert.ok(varies(r.headers, 'Cookie') && varies(r.headers, 'Authorization'), `${p} still varies on Cookie and Authorization`);
        }
    });

    await check('the same address by a Markdown-first Accept is the twin, and it varies too', async () => {
        for (const p of pages) {
            const r = await t.get(p, { headers: { accept: MARKDOWN_FIRST } });
            assert.strictEqual(r.status, 200, `${p} by Accept answers`);
            assert.match(r.headers.get('content-type') || '', /^text\/markdown/, `${p} by Accept is Markdown`);
            assert.ok(varies(r.headers, 'Accept'), `${p}'s twin says Vary: Accept`);
            assert.ok(r.text.includes(`canonical: ${JSON.stringify(`https://openvibe.coupons${p}`)}`), `${p}'s twin names its page`);
        }
    });

    await check('warm order HTML, Markdown, HTML at one address gives the right format each time', async () => {
        for (const [accept, type] of [['text/html', /^text\/html/], [MARKDOWN_FIRST, /^text\/markdown/], ['text/html', /^text\/html/]]) {
            const r = await t.get('/about', { headers: { accept } });
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type') || '', type, `/about with ${accept}`);
            assert.ok(varies(r.headers, 'Accept'), `/about with ${accept} says Vary: Accept`);
        }
    });

    await check('a signed-in page keeps its private shape and varies on Accept too', async () => {
        const r = await t.get('/', { as: alice, headers: { accept: 'text/html' } });
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('cache-control') || '', /private/);
        assert.ok(varies(r.headers, 'Accept') && varies(r.headers, 'Cookie'));
    });

    await check('the crawl files answer a Markdown-first reader with the same file as a browser', async () => {
        for (const p of FILES) {
            const plain = await t.get(p, { headers: { accept: '*/*' } });
            const md = await t.get(p, { headers: { accept: MARKDOWN_FIRST } });
            assert.strictEqual(plain.status, 200, `${p} is served`);
            assert.strictEqual(md.status, 200, `${p} with a Markdown-first Accept is not a 404`);
            assert.strictEqual(md.headers.get('content-type'), plain.headers.get('content-type'), `${p} keeps its own type`);
            assert.strictEqual(md.text, plain.text, `${p} is the same file for both readers`);
        }
    });

    await check('the named twins are unchanged, and an unknown one is a 404', async () => {
        const twin = await t.get('/about.md');
        assert.strictEqual(twin.status, 200);
        assert.match(twin.headers.get('content-type') || '', /^text\/markdown/);
        assert.strictEqual((await t.get('/no-such-page.md')).status, 404);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
