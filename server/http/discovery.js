'use strict';

/**
 * Crawl and machine-readability artifacts (roadmap §32.4/§32.5):
 *
 *   GET /robots.txt                sitemap location + explicit automated-consumer policy
 *   GET /llms.txt                  orientation for language models
 *   GET /llms-full.txt             the same orientation with every indexable entry's short summary
 *   GET /sitemap.xml               sitemap index over the two sections below
 *   GET /sitemaps/merchants.xml    active shops with at least one active code (the gate decides)
 *   GET /sitemaps/coupons.xml      active codes only; lastmod = the code's real last change
 *   GET /feed.xml, /feed.atom, /feed.json  newly added active codes (RSS/Atom via seo.feedXml)
 *   GET /atom.xml                          same Atom feed as /feed.atom
 *   GET /m/:slug/feed.xml                  one shop's active codes
 *
 * Built from the database on every request, never for a viewer. Expired, taken-down, pending and
 * not-yet-reviewed codes, and pending or disabled shops, never appear: the lists start from the
 * active-results query, and every entry also passes through the gate.
 */
const crypto = require('crypto');
const express = require('express');
const seo = require('openvibe-publishing/seo');
const sharedSeo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const pages = require('../render/pages');

function createDiscoveryRoutes({ config, store, merchants, coupons, publication }) {
    const router = express.Router();
    const abs = (p, opts) => seo.canonicalUrl(config.baseUrl, p, opts);
    const xml = (res, body, type = 'application/xml') => res.type(type).set('Cache-Control', cache.htmlHeaders({ maxAge: 300 })).send(body);
    const sendFeed = (req, res, type, body) => {
        const etag = `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
        res.type(type).set('Cache-Control', 'public, max-age=300').set('ETag', etag);
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
        return res.send(body);
    };
    const bootTime = store.now();

    async function activeEntries() {
        const byMerchant = new Map();
        const out = [];
        for (const c of await coupons.allActive()) {
            let m = byMerchant.get(c.merchant_id);
            if (!m) { m = await merchants.byId(c.merchant_id); byMerchant.set(c.merchant_id, m); }
            out.push({ c, m, decision: publication.couponDecision(c, m) });
        }
        return out;
    }

    // The short, honest one-liner for a code: status and expiry, never the submitted description.
    function couponSummary(c) {
        return `${pages.STATUS_LABEL[c.status]}. ${c.expires_at != null ? `Expires ${new Date(c.expires_at).toISOString().slice(0, 10)}.` : 'Expiry unknown.'}`;
    }

    router.get('/robots.txt', (_req, res) => {
        const body = [
            '# openvibe.coupons automated-consumer policy: search engines and AI crawlers are welcome to read',
            '# shop and code pages, their .json twins, feeds and sitemaps. Forms, sign-in, staff pages and the',
            '# API are not for crawling. Pages decide their own indexability (meta robots / X-Robots-Tag):',
            '# an expired code stays readable but is noindex; a Disallow is not a noindex.',
            sharedSeo.robotsTxt({ sitemaps: [abs('/sitemap.xml')], disallow: ['/auth/', '/api/', '/submit', '/connect-extension', '/staff', '/watching'] }),
        ].join('\n');
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(body);
    });

    router.get('/llms.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(sharedSeo.llmsTxt({
            name: 'OpenVibe.Coupons',
            summary: pages.SITE_SUMMARY,
            details: 'A code\'s status is exactly one of unknown, reported_working, reported_failed, expired or disabled. Only recent reports by people can make a code reported_working or reported_failed; a submission, a source or a model cannot. An expiry that nobody stated is "unknown" (null in JSON), and restrictions that were not stated are absent, not "none". Every shop page has a JSON twin at /m/<slug>.json and every code at /c/<id>.json with the same content. Expired and taken-down codes are not in lists, feeds or sitemaps.',
            markdown: true,
            base: config.baseUrl,
            sections: [
                { title: 'Start here', links: [
                    { title: 'OpenVibe.Coupons', url: abs('/'), note: 'all shops with recently added codes' },
                    { title: 'How codes are labelled', url: abs('/about'), note: 'statuses, the confidence formula, expiry, privacy' },
                    { title: 'The OpenVibe Companion', url: abs('/companion'), note: 'the open-source browser extension: codes for the shop you are on, tried when you ask; never rewrites referral links' },
                    { title: 'Glossary', url: abs('/glossary'), note: 'the OpenVibe terms whose official page lives on OpenVibe.Coupons; JSON at /api/glossary' },
                ] },
                // The API is a primary entry for an agent; a shop as JSON is named in its note (a link to "/" would read
                // as the home's Markdown twin).
                { title: 'Data', links: [
                    { title: 'Merchant lookup API', url: abs('/api/v1/merchants/resolve?host=amazon.com', { query: ['host'] }), note: 'any shop as JSON: append .json to its URL (/m/<slug>.json). GET /api/v1/merchants/resolve?host=<shop host> (a worked example above) and GET /api/v1/merchants/<id>/coupons; anonymous, rate-limited' },
                ] },
            ],
            optional: [
                { title: 'Sitemap', url: abs('/sitemap.xml') },
                { title: 'Feeds', url: abs('/feed.xml'), note: `RSS and Atom (${abs('/feed.atom')}) for new verified coupons` },
                { title: 'RSS', url: abs('/feed.xml') },
                { title: 'Atom', url: abs('/feed.atom') },
                { title: 'JSON Feed', url: abs('/feed.json') },
                { title: 'Full text for language models', url: abs('/llms-full.txt') },
            ],
        }));
    });

    // The full-text AI map: the llms.txt header, then one section of exactly the entries its
    // sitemaps index (the same gate), each as a title, URL and short summary — never full source text.
    router.get('/llms-full.txt', async (_req, res) => {
        const entries = (await activeEntries()).filter((e) => e.decision.indexable);
        const byMerchant = new Map();
        for (const e of entries) {
            const cur = byMerchant.get(e.m.id);
            if (cur) cur.count++;
            else byMerchant.set(e.m.id, { m: e.m, count: 1 });
        }
        const shops = [...byMerchant.values()]
            .filter(({ m, count }) => publication.merchantDecision(m, count).indexable)
            .map(({ m, count }) => ({ title: `${m.name} coupon codes`, url: publication.merchantUrl(m), text: `${count} active code${count === 1 ? '' : 's'} right now.` }));
        const codes = entries.map(({ c, m }) => ({ title: `${c.code} — ${c.title} (${m.name})`, url: publication.couponUrl(c), text: couponSummary(c) }));
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(sharedSeo.llmsFull({
            site: 'OpenVibe.Coupons',
            summary: pages.SITE_SUMMARY,
            base: config.baseUrl,
            maxBytes: 512 * 1024,
            sections: [{ title: 'Shops and codes', pages: [...shops, ...codes] }],
        }));
    });

    function merchantEntries(entries) {
        const byMerchant = new Map();
        for (const e of entries) {
            const cur = byMerchant.get(e.m.id);
            if (!cur) byMerchant.set(e.m.id, { m: e.m, count: 1, lastmod: e.c.updated_at });
            else { cur.count++; cur.lastmod = Math.max(cur.lastmod, e.c.updated_at); }
        }
        return [...byMerchant.values()].map(({ m, count, lastmod }) => ({ loc: publication.merchantUrl(m), lastmod: Math.max(lastmod, m.updated_at), decision: publication.merchantDecision(m, count) }));
    }

    router.get('/sitemap.xml', async (_req, res) => {
        const entries = await activeEntries();
        const coupons = entries.filter((e) => e.decision.indexable);
        const merchants = merchantEntries(entries).filter((e) => e.decision.indexable);
        const newest = (rows, time) => rows.length ? new Date(Math.max(...rows.map(time))).toISOString() : undefined;
        xml(res, seo.sitemapIndex([
            { loc: abs('/sitemaps/pages.xml'), lastmod: newest(coupons, (e) => e.c.updated_at) },
            { loc: abs('/sitemaps/merchants.xml'), lastmod: newest(merchants, (e) => e.lastmod) },
            { loc: abs('/sitemaps/coupons.xml'), lastmod: newest(coupons, (e) => e.c.updated_at) },
        ]));
    });

    // The site's own pages (12-15, the owner: "anything not offered to search engines is offered": the home itself,
    // the companion, About and Updates were in no sitemap; only shops and codes were).
    router.get('/sitemaps/pages.xml', (_req, res) => {
        xml(res, sharedSeo.sitemapXml(['/', '/companion', '/about', '/updates', '/glossary'].map((p) => ({ loc: abs(p) }))));
    });

    router.get('/sitemaps/coupons.xml', async (_req, res) => {
        xml(res, seo.sitemap((await activeEntries()).map((e) => ({ loc: publication.couponUrl(e.c), lastmod: e.c.updated_at, decision: e.decision }))).files[0]);
    });

    router.get('/sitemaps/merchants.xml', async (_req, res) => {
        xml(res, seo.sitemap(merchantEntries(await activeEntries())).files[0]);
    });

    // ── Feeds ───────────────────────────────────────────────
    function feedItems(list) {
        return list.map(({ c, m, decision }) => ({
            id: `urn:openvibe:coupons:${c.id}`,
            url: publication.couponUrl(c),
            title: `${c.code} — ${c.title} (${m.name})`,
            summary: couponSummary(c),
            published: c.created_at,
            updated: c.updated_at,
            tags: [m.name],
            decision,
        }));
    }
    const recent = async () => (await activeEntries()).filter((e) => e.decision.listable).slice(0, 50);
    const channel = { title: 'OpenVibe.Coupons — new codes', link: abs('/'), description: 'Codes added to OpenVibe.Coupons, with their status and expiry.', language: 'en' };
    const publicFeedItems = async () => feedItems(await recent()).map((i) => ({
        title: i.title, link: i.url, guid: i.id, description: i.summary, published: i.published, updated: i.updated,
    }));
    async function sendMainFeed(req, res, format) {
        const items = await publicFeedItems();
        const xml = sharedSeo.feedXml({ ...channel, ...(items.length ? {} : { updated: bootTime }), selfUrl: abs(format === 'rss' ? '/feed.xml' : '/feed.atom'), items }, { format });
        return sendFeed(req, res, format === 'rss' ? 'application/rss+xml' : 'application/atom+xml', xml);
    }
    router.get('/feed.xml', async (req, res) => sendMainFeed(req, res, 'rss'));
    router.get('/feed.atom', async (req, res) => sendMainFeed(req, res, 'atom'));
    router.get('/atom.xml', async (req, res) => sendMainFeed(req, res, 'atom'));
    router.get('/feed.json', async (_req, res) => {
        res.type('application/feed+json').set('Cache-Control', cache.htmlHeaders({ maxAge: 300 })).send(JSON.stringify(seo.jsonFeed({ ...channel, feedUrl: abs('/feed.json') }, feedItems((await activeEntries()).slice(0, 50)))));
    });
    router.get('/m/:slug/feed.xml', async (req, res, next) => {
        const m = await merchants.get(req.params.slug);
        if (!m || m.status !== 'active' || m.slug !== req.params.slug) return next();
        const list = (await coupons.active(m.id)).map((c) => ({ c, m, decision: publication.couponDecision(c, m) }));
        xml(res, seo.rssFeed({ title: `${m.name} codes — OpenVibe.Coupons`, link: publication.merchantUrl(m), description: `Active codes for ${m.name}.`, feedUrl: abs(`/m/${m.slug}/feed.xml`), language: 'en' }, feedItems(list)), 'application/rss+xml');
    });

    return router;
}

module.exports = { createDiscoveryRoutes };
