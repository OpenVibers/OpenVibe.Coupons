'use strict';
/**
 * Only an Accept that prefers Markdown reaches the Markdown layer (plan card 37, SEARCH-02). A browser may list
 * `text/markdown` at a low q; until now any mention of it sent the request to the layer, which answers the page as
 * rendered signed out with `public, max-age=300`. A signed-in reader got the signed-out page, and a shared cache could
 * keep it. A reader that does prefer Markdown still gets the twin; the named twins (.md, ?format=markdown) are unchanged.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');

const BROWSER_LOW_MD = 'text/html,application/xhtml+xml,text/markdown;q=0.1,*/*;q=0.8';
const MD_FIRST = 'text/markdown, text/html;q=0.9, */*;q=0.8';
const SIGN_OUT = /action="\/auth\/logout"|href="\/auth\/logout"|Sign out/i;

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const shop = await t.merchant({ name: 'Green Grocer', host: 'greengrocer.co.uk' });

    await check('a signed-in browser that lists Markdown low gets its own private page', async () => {
        const plain = await t.get('/', { as: alice, headers: { accept: 'text/html' } });
        assert.strictEqual(plain.status, 200);
        assert.match(plain.headers.get('cache-control') || '', /private/, 'the signed-in page is private');
        assert.match(plain.text, SIGN_OUT, 'the signed-in page offers sign out');
        for (const p of ['/', '/about', `/m/${shop.slug}`]) {
            const r = await t.get(p, { as: alice, headers: { accept: BROWSER_LOW_MD } });
            assert.strictEqual(r.status, 200, `${p} answers`);
            assert.match(r.headers.get('content-type') || '', /^text\/html/, `${p} is HTML`);
            assert.doesNotMatch(r.headers.get('cache-control') || '', /public/, `${p} is not kept by shared caches (got "${r.headers.get('cache-control')}")`);
            assert.match(r.headers.get('cache-control') || '', /private/, `${p} keeps the signed-in private shape`);
            assert.match(r.text, SIGN_OUT, `${p} is the signed-in page, not the signed-out one`);
        }
    });

    await check('the same Accept with Markdown at q=0 or tied behind HTML stays the page', async () => {
        for (const accept of ['text/html, text/markdown;q=0', 'text/html, text/markdown', '*/*, text/markdown;q=0.5', 'text/x-markdown-ish, text/html']) {
            const r = await t.get('/about', { as: alice, headers: { accept } });
            assert.match(r.headers.get('content-type') || '', /^text\/html/, `${accept} is HTML`);
            assert.match(r.headers.get('cache-control') || '', /private/, `${accept} keeps the private page`);
        }
    });

    await check('a reader that prefers Markdown still gets the twin', async () => {
        for (const accept of [MD_FIRST, 'text/markdown', 'text/html;q=0.5, text/markdown']) {
            const r = await t.get('/about', { headers: { accept } });
            assert.strictEqual(r.status, 200, accept);
            assert.match(r.headers.get('content-type') || '', /^text\/markdown/, `${accept} is Markdown`);
        }
    });

    await check('the named twins answer whatever the Accept says', async () => {
        for (const p of ['/about.md', '/about?format=markdown']) {
            const r = await t.get(p, { headers: { accept: 'text/html' } });
            assert.strictEqual(r.status, 200, p);
            assert.match(r.headers.get('content-type') || '', /^text\/markdown/, `${p} is Markdown`);
        }
        assert.strictEqual((await t.get('/no-such-page.md')).status, 404);
    });

    // /.well-known/search is the layer's own address, not a site page, and agent.json advertises it. The layer answers it
    // whatever the Accept says, so the gate must not turn it into the site's 404: until this change a reader that listed
    // Markdown anywhere reached it, and narrowing the gate to Markdown-first readers must not drop it.
    await check('the search agent.json advertises answers whatever the Accept says', async () => {
        const card = await t.get('/.well-known/agent.json');
        assert.match(card.text, /"search":"https:\/\/openvibe\.coupons\/\.well-known\/search"/, 'agent.json names the search');
        const asked = [];
        const search = http.createServer((req, res) => {
            asked.push(req.url);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ results: [{ url: 'https://openvibe.coupons/about', title: 'About', text: 'How codes are labelled', score: 0.9 }] }));
        });
        await new Promise((r) => search.listen(0, '127.0.0.1', r));
        const was = process.env.SEARCH_INTERNAL_URL;
        process.env.SEARCH_INTERNAL_URL = `http://127.0.0.1:${search.address().port}`;
        try {
            for (const accept of [BROWSER_LOW_MD, 'application/json, text/markdown;q=0.5', 'application/json', '*/*', MD_FIRST]) {
                const before = asked.length;
                const r = await t.get('/.well-known/search?q=labelled', { headers: { accept } });
                assert.strictEqual(r.status, 200, `${accept}: the search answers (got ${r.status})`);
                assert.match(r.headers.get('content-type') || '', /^text\/markdown/, `${accept}: the search's Markdown`);
                assert.match(r.headers.get('cache-control') || '', /no-store/, `${accept}: never kept by a cache`);
                assert.match(r.text, /openvibe\.coupons\/about/, `${accept}: the upstream's passage`);
                assert.strictEqual(asked.length, before + 1, `${accept}: Search was asked once`);
            }
            // Only the exact address passes: a lookalike keeps the site's own answer, and Search is not asked.
            const before = asked.length;
            for (const p of ['/.well-known/searchx?q=labelled', '/.well-known/search/x?q=labelled']) {
                const r = await t.get(p, { as: alice, headers: { accept: 'text/html' } });
                assert.strictEqual(r.status, 404, `${p} is the site's 404`);
                assert.doesNotMatch(r.headers.get('cache-control') || '', /public/, `${p} is not kept by shared caches`);
            }
            assert.strictEqual(asked.length, before, 'a lookalike never reaches Search');
        } finally {
            if (was === undefined) delete process.env.SEARCH_INTERNAL_URL; else process.env.SEARCH_INTERNAL_URL = was;
            await new Promise((r) => search.close(r));
        }
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
