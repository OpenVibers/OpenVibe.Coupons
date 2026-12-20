'use strict';
/**
 * OpenVibe.Coupons's glossary (plan-link-graph-1218 piece 7): a per-site, indexable glossary built from the
 * network term registry, keeping only terms whose official page is on openvibe.coupons, with DefinedTerm
 * JSON-LD, JSON at /api/glossary, sitemap/llms discovery and a quiet empty state when Network is down.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const TERMS = {
    version: '2026-12-19.1',
    terms: [
        { id: 'site:coupons', label: 'OpenVibe.Coupons', aliases: ['Coupons'], url: 'https://openvibe.coupons/', summary: 'Codes that work', site: 'coupons', kind: 'site', sameAs: 'https://www.wikidata.org/wiki/Q1' },
        { id: 'about', label: 'How codes are labelled', aliases: ['about'], url: 'https://openvibe.coupons/about', summary: 'Statuses, confidence, expiry and privacy.', site: 'coupons', kind: 'page' },
        { id: 'codes', label: 'Coupon codes', url: 'https://openvibe.coupons/c/cpn_test', site: 'coupons', kind: 'page' },
        { id: 'bad-sameas', label: 'Bad sameAs', url: 'https://openvibe.coupons/companion', summary: 'The browser extension.', site: 'coupons', kind: 'page', sameAs: 'http://insecure.example/x' },
        { id: 'live', label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'A live site.', site: 'live', kind: 'site' },
        { id: 'bad-js', label: 'Bad JS', url: 'javascript:alert(1)', summary: 'x', site: 'coupons' },
        { id: 'bad-http', label: 'Insecure', url: 'http://openvibe.coupons/x', summary: 'x', site: 'coupons' },
        { id: 'other', label: 'Other coupons', url: 'https://coupons.example/x', summary: 'x', site: 'coupons' },
        { id: 'site:coupons', label: 'Duplicate', url: 'https://openvibe.coupons/', summary: 'dupe', site: 'coupons' },
    ],
};

function termsFetch({ status = 200, payload = TERMS, calls }) {
    return async (url, init) => {
        const raw = String(url);
        if (raw.includes('/api/v1/terms')) {
            if (calls) calls.push(raw);
            return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
        }
        return globalThis.fetch(url, init);
    };
}

(async () => {
    const calls = [];
    const t = await boot({ fetchImpl: termsFetch({ calls }) });
    try {
        await check('GET /api/glossary: Coupons-only terms, safe URLs, sorted, deduped, cached', async () => {
            const r = await t.get('/api/glossary');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type') || '', /^application\/json/);
            assert.match(r.headers.get('cache-control') || '', /^public, max-age=300$/);
            const j = r.json();
            assert.strictEqual(j.version, TERMS.version);
            assert.deepStrictEqual(j.terms.map((x) => x.label), ['Bad sameAs', 'Coupon codes', 'How codes are labelled', 'OpenVibe.Coupons']);
            assert.deepStrictEqual(j.terms.find((x) => x.label === 'OpenVibe.Coupons'), {
                id: 'site:coupons', label: 'OpenVibe.Coupons', summary: 'Codes that work',
                url: 'https://openvibe.coupons/', site: 'coupons', kind: 'site', sameAs: 'https://www.wikidata.org/wiki/Q1',
            });
            assert.strictEqual(j.terms.find((x) => x.label === 'Coupon codes').summary, 'Official page on the OpenVibe network.');
            assert.ok(!('sameAs' in j.terms.find((x) => x.label === 'Bad sameAs')), 'an insecure sameAs is dropped');
            const all = JSON.stringify(j);
            assert.ok(!all.includes('OpenVibe.Live') && !all.includes('javascript:') && !all.includes('insecure') && !all.includes('coupons.example') && !all.includes('Duplicate'),
                'other hosts, non-https targets and duplicates never reach the glossary');
            assert.strictEqual(calls.length, 1, 'the first request reads the registry once');
        });

        await check('GET /glossary: server-rendered terms, DefinedTerm JSON-LD, canonical and heading', async () => {
            const r = await t.get('/glossary');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type') || '', /^text\/html/);
            assert.match(r.headers.get('cache-control') || '', /^public, max-age=60/);
            assert.ok(r.text.includes('<link rel="canonical" href="https://openvibe.coupons/glossary">'), 'canonical');
            assert.match(r.text, /<meta name="robots" content="index, follow">/);
            assert.ok(r.text.includes('<h1>OpenVibe.Coupons glossary</h1>') && r.text.includes('Terms on OpenVibe.Coupons'), 'page heading');
            assert.ok(r.text.includes('href="https://openvibe.coupons/about"') && r.text.includes('Statuses, confidence, expiry and privacy.'), 'term link and summary rendered');
            assert.ok(!r.text.includes('OpenVibe.Live') && !r.text.includes('javascript:') && !r.text.includes('coupons.example'), 'no out-of-scope or unsafe term rendered');
            const ld = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1])).flatMap((b) => (Array.isArray(b) ? b : b['@graph'] || [b]));
            const set = ld.find((x) => x['@type'] === 'DefinedTermSet');
            assert.ok(set, 'DefinedTermSet JSON-LD');
            assert.strictEqual(set.url, 'https://openvibe.coupons/glossary');
            assert.strictEqual(set.hasDefinedTerm.length, 4);
            const coupons = set.hasDefinedTerm.find((x) => x.name === 'OpenVibe.Coupons');
            assert.ok(coupons && coupons.url === 'https://openvibe.coupons/' && coupons.sameAs === 'https://www.wikidata.org/wiki/Q1');
            const bad = set.hasDefinedTerm.find((x) => x.name === 'Bad sameAs');
            assert.ok(bad && !('sameAs' in bad), 'only a safe https sameAs is in JSON-LD');
            assert.strictEqual(calls.length, 1, 'the page shares the cached registry read');
        });

        await check('sitemap and llms list the glossary page', async () => {
            const own = await t.get('/sitemaps/pages.xml');
            assert.ok(own.text.includes('<loc>https://openvibe.coupons/glossary</loc>'), 'sitemap lists /glossary');
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('https://openvibe.coupons/glossary'), 'llms names the glossary');
        });
    } finally { await t.close(); }

    const failCalls = [];
    const down = await boot({ fetchImpl: termsFetch({ status: 503, payload: { error: 'down' }, calls: failCalls }) });
    try {
        await check('a registry that cannot be read shows the empty state with no-store, not invented terms', async () => {
            const page = await down.get('/glossary');
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('The glossary is being rebuilt from the OpenVibe term registry.'), 'honest empty state');
            assert.ok(!page.text.includes('hasDefinedTerm'), 'no invented DefinedTerm entries');
            assert.strictEqual(page.headers.get('cache-control'), 'private, no-store');
            const api = await down.get('/api/glossary');
            assert.strictEqual(api.status, 200);
            assert.deepStrictEqual(api.json(), { version: null, terms: [] });
            assert.strictEqual(api.headers.get('cache-control'), 'no-store');
            assert.strictEqual(failCalls.length, 1, 'a failed registry read is not hammered on every request');
        });
    } finally { await down.close(); }

    await check('oversized registry bodies and term lists are capped before parse/sort', async () => {
        const gl = require('../server/http/glossary');
        const oversized = await gl.createGlossary({
            termsUrl: 'https://openvibe.coupons/api/v1/terms',
            log: { warn() {} },
            fetchImpl: async () => new Response(JSON.stringify({ version: 'x', terms: [], pad: 'a'.repeat(gl.MAX_BODY_BYTES + 100) }), { status: 200 }),
        });
        const out = await oversized.get();
        assert.strictEqual(out.fallback, true, 'an oversized registry response is refused, not parsed');
        assert.deepStrictEqual(out.terms, []);
        const many = { terms: Array.from({ length: gl.MAX_TERMS + 25 }, (_, i) => ({ id: `t${i}`, label: `Term ${String(i).padStart(5, '0')}`, url: `https://openvibe.coupons/p/${i}`, summary: 'x' })) };
        assert.strictEqual(gl.cleanTerms(many).length, gl.MAX_TERMS, 'term list is capped before sorting');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
