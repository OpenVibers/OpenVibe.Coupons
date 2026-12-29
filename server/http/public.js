'use strict';

/**
 * Public, server-rendered routes — useful without JavaScript:
 *
 *   GET  /                          shops, recently added codes, search (?q=)
 *   GET  /about                     statuses, the confidence formula, expiry, privacy, the helper
 *   GET  /m/:slug                   a shop: active codes with status, confidence, last report time,
 *                                   restrictions, expiry or "unknown"; recently ended codes apart
 *   GET  /m/:slug.json              the same as data, every active code in pages (?offset=, ?limit= up to 200) with the total
 *   GET  /c/:id, /c/:id.json        one code (an expired code: noindex; taken down: 410)
 *   POST /c/:id/report              worked / didn't work (signed in, form token)
 *   POST /m/:slug/watch             watch / stop watching (signed in, form token)
 *   GET  /submit, POST /submit      submit a code (signed in, form token)
 *   GET  /connect-extension         create / revoke browser-helper tokens (signed in, form token)
 *   GET  /watching                  your watched shops (your own session)
 *   GET  /staff …                   review and moderation (Network admins, COUPONS_STAFF_SUBJECTS)
 *
 * Caching: only pages rendered for an ANONYMOUS visitor with status 200 are `public, max-age=60`;
 * everything else is `private, no-store`. All pages vary on Cookie, Authorization and Accept.
 */
const express = require('express');
const ovServe = require('openvibe-shared/serve');
const frame = require('openvibe-shared/frame');
const showcase = require('openvibe-shared/showcase');
const cache = require('openvibe-shared/cache-policy');
const seo = require('openvibe-publishing/seo');
const sharedSeo = require('openvibe-shared/seo');
const { renderPage, oneGraph } = require('../render/layout');
const pages = require('../render/pages');
const shop = require('../render/store');
const offer = require('../render/offer');
const home = require('../render/home');
// The short home (the owner's rule, 2026-10-30): pick blocks and folds.
const { csrfToken, checkCsrf } = require('../auth/forms');
const { ApiError } = require('./errors');
const { pageQuery, nextPage } = require('./paging');
const confidence = require('../domain/confidence');
const { SCOPES } = require('../auth/capabilities');

const COUPON_ID_RE = /^cpn_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const FEED_TAGS = sharedSeo.feedLinkTags({ rss: '/feed.xml', atom: '/feed.atom', title: 'New codes' });

// The one Share sheet (openvibe-shared ov-share.js): its stylesheet and script, and the gate that draws itself from
// markup. A page with a Share button needs the shared navbar, which loads the sheet on the first press.
const SHARE_HEAD = `<link rel="stylesheet" href="${ovServe.url('ov-share.css')}"><script src="${ovServe.url('ov-share.js')}" defer></script>`;

/**
 * A code page's meta description, from the code's own facts and never its submitted description: the code, what it
 * is for and where, then its status, expiry, minimum spend, new-customer rule and recent reports, kept under 160
 * characters. It was "Validity unknown. Expiry unknown." on nearly every code page, the same line 156 times.
 */
function couponDescription(v, m) {
    const facts = [pages.STATUS_LABEL[v.status], v.expiry.known ? `expires ${v.expiry.expires_at.slice(0, 10)}` : 'no expiry stated'];
    const min = (v.restrictions || []).find((r) => r.kind === 'min_spend');
    if (min) facts.push(`minimum spend ${min.amount}`);
    if ((v.restrictions || []).some((r) => r.kind === 'new_customers_only')) facts.push('new customers only');
    const { worked = 0, failed = 0, window_days: days } = v.reports || {};
    if (worked || failed) facts.push(`${worked} worked and ${failed} failed in ${days} days`);
    const text = `Coupon code ${v.code} for ${v.title} at ${m.name}: ${facts.join(', ')}.`;
    return text.length <= 160 ? text : `${text.slice(0, 159).replace(/\s+\S*$/, '')}…`;
}

function createPublicRoutes(ctx) {
    const { config, store, merchants, coupons, reports, watches, installs, publication, viewers, moderation, actorLimits } = ctx;
    const router = express.Router();
    const form = express.urlencoded({ extended: false, limit: '32kb' });
    router.use(viewers.pages());
    // Per-actor limits on the forms (http/actor-limits.js), before the form is read: each shares its budget
    // with the API route that does the same thing. Revoking a browser helper is never limited.
    const B = (name) => actorLimits.budget(name);

    // ── Helpers ─────────────────────────────────────────────
    function cacheHeaders(res, { cacheable, robots }) {
        res.vary('Cookie');
        res.vary('Authorization');
        // One address, two answers: this HTML, and its Markdown twin for a reader whose Accept prefers Markdown
        // (openvibe-shared/agent-layer, mounted in app.js). A shared cache must key on Accept, or the public
        // HTML could be handed to an agent that asked for Markdown, or the other way round (SEARCH-02).
        res.vary('Accept');
        res.set('Cache-Control', cacheable ? cache.htmlHeaders({ maxAge: 60 }) : cache.htmlHeaders({ private: true }));
        if (robots && robots !== 'index, follow') res.set('X-Robots-Tag', robots);
    }

    function send(req, res, status, page, { cacheable = false } = {}) {
        cacheHeaders(res, { cacheable: cacheable && req.viewer.kind === 'anonymous' && status === 200, robots: page.decision.robots });
        res.status(status).type('html').send(renderPage({ ...page, viewer: req.viewer, config, path: req.originalUrl }));
    }

    /** A decision for pages that are not a shop or a code. */
    function pageDecision(path, { indexable = true, query = [] } = {}) {
        // A request path that would leave the origin ("//host/x", sent by scanners) has no canonical of its own:
        // canonicalUrl() refuses it, which turned a 404 into a 500. It gets the site's root, never indexed.
        let canonicalUrl;
        try { canonicalUrl = seo.canonicalUrl(config.baseUrl, path, { query }); } catch { canonicalUrl = seo.canonicalUrl(config.baseUrl, '/'); indexable = false; }
        return seo.evaluate({
            state: indexable ? 'published' : 'draft', visibility: indexable ? 'public' : 'private',
            canonicalUrl, wordCount: 0,
        }, { policy: { minWords: 0 }, now: store.now() });
    }

    function messagePage(req, res, status, heading, text, action) {
        send(req, res, status, { title: heading, decision: pageDecision(req.path, { indexable: false }), body: pages.message({ heading, text, action }) });
    }
    const notFound = (req, res) => messagePage(req, res, 404, 'Not found', 'There is nothing at this address.', { href: '/', label: 'All shops' });

    const csrf = (req) => csrfToken(config, req.viewer);
    function requireUser(req, res) {
        if (req.viewer.kind === 'user' && req.viewer.subject) return true;
        res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        return false;
    }
    function requireForm(req, res) {
        if (!requireUser(req, res)) return false;
        if (!checkCsrf(config, req.viewer, req.body && req.body.csrf)) {
            messagePage(req, res, 403, 'Form expired', 'This form expired or did not come from this site. Go back, reload the page and try again.');
            return false;
        }
        return true;
    }
    const safeBack = (b, fallback) => (typeof b === 'string' && /^\/(?![/\\])[^\s]*$/.test(b) ? b : fallback);
    const withFlash = (path, key) => `${path}${path.includes('?') ? '&' : '?'}done=${key}`;
    const FLASH = {
        reported: 'Thanks — your report was recorded.',
        report_same: 'You already reported that today; nothing changed.',
        report_corrected: 'Your report for today was updated.',
        watching: 'You are watching this shop.',
        unwatched: 'You stopped watching this shop.',
    };

    function jsonLd(m, v) {
        const nodes = [
            seo.structuredData.breadcrumbs([{ name: 'Coupons', url: `${config.baseUrl}/` }, { name: m.name, url: publication.merchantUrl(m) }, ...(v ? [{ name: v.code, url: v.url }] : [])]),
            seo.structuredData.webPage({ url: v ? v.url : publication.merchantUrl(m), name: v ? `${v.code} — ${v.title}` : `${m.name} coupon codes`, dateModified: v ? v.updated_at : null, inLanguage: 'en' }),
        ];
        // A code's own page carries one JSON-LD script: every node in one @graph. The Product/Offer is
        // there only where the page itself shows a price or an amount off with a currency.
        if (!v) return nodes;
        const product = offer.productOf(v, { merchant: { name: m.name, url: publication.merchantUrl(m) }, now: store.now() });
        if (product) nodes.push(product);
        return oneGraph(nodes, { siteUrl: config.baseUrl });
    }

    // ── Home, about ─────────────────────────────────────────
    // What shipped on OpenVibe.Coupons: the shared update log every OpenVibe site has.
    router.get('/updates', (req, res) => send(req, res, 200, {
        title: 'What shipped on OpenVibe.Coupons', description: 'Every change deployed to OpenVibe.Coupons, newest first.',
        decision: pageDecision('/updates'), canonical: `${config.baseUrl}/updates`,
        body: frame.updatesBody({ service: 'coupons', siteName: 'OpenVibe.Coupons' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`,
    }, { cacheable: true }));
    // The front page (render/home.js). Its cards: codes people reported working, then what ends soon, then the newest;
    // a code shows once.
    const DAY = 24 * 3600 * 1000;
    const HOME_CARDS = 8;
    async function homePage(req, res) {
        const now = store.now();
        const [stats, workingRows, endingRows, recentRows, shops] = await Promise.all([
            coupons.homeStats({ endingWithinMs: 7 * DAY, addedSinceMs: 7 * DAY, reportsSinceMs: confidence.WINDOW_DAYS * DAY }),
            coupons.reportedWorking(HOME_CARDS), coupons.endingSoon(7 * DAY, HOME_CARDS), coupons.recentActive(HOME_CARDS * 3),
            merchants.listActive({ limit: 500 }),
        ]);
        const byId = new Map(shops.map((m) => [m.id, m]));
        const shown = new Set();
        const take = async (rows) => {
            const keep = [];
            for (const c of rows) {
                if (keep.length >= HOME_CARDS || shown.has(c.id) || !byId.has(c.merchant_id)) continue;
                shown.add(c.id);
                keep.push(c);
            }
            return await Promise.all(keep.map(async (c) => ({ view: await coupons.view(c, { merchant: byId.get(c.merchant_id) }), merchant: byId.get(c.merchant_id) })));
        };
        const working = await take(workingRows);
        const ending = await take(endingRows);
        const recent = await take(recentRows);
        const counts = await coupons.activeCounts(shops.map((m) => m.id));
        const list = shops.map((m) => ({ merchant: m, active: counts.get(m.id) || 0 }));
        const faq = home.faqItems({ windowDays: confidence.WINDOW_DAYS });
        const listed = [...working, ...ending, ...recent];
        send(req, res, 200, {
            title: 'Promo codes & coupons with end dates',
            description: 'Promo codes for online shops, each with the deal it is for, its stated end date and what people reported when they tried it. Never called working without reports.',
            decision: pageDecision('/'), canonical: `${config.baseUrl}/`,
            // The service's own one-line summary: the shell turns it into the ai-summary meta and the WebPage JSON-LD.
            summary: pages.SITE_SUMMARY, styles: [showcase.STYLESHEET], bodyClass: 'home',
            // The rule that shows the picked block of the codes' pick block: one per block, written for this page.
            feeds: [{ type: 'json', href: '/feed.json', title: 'New codes (JSON Feed)' }],
            feedLinks: FEED_TAGS,
            jsonLd: [
                { '@context': 'https://schema.org', '@type': 'WebSite', name: 'OpenVibe.Coupons', url: `${config.baseUrl}/`, potentialAction: { '@type': 'SearchAction', target: `${config.baseUrl}/?q={q}`, 'query-input': 'required name=q' } },
                ...(listed.length ? [{ '@context': 'https://schema.org', '@type': 'ItemList', name: 'Coupon codes on OpenVibe.Coupons', itemListElement: listed.map((x, i) => ({ '@type': 'ListItem', position: i + 1, url: x.view.url, name: x.view.title })) }] : []),
                home.faqJsonLd(faq),
            ],
            body: home.homePage({ now, stats, working, ending, recent, merchants: list, total: list.length, faq, windowDays: confidence.WINDOW_DAYS }),
        }, { cacheable: true });
    }

    router.get('/', async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 60) : '';
        if (!q) return await homePage(req, res);
        // A shop search: its matches, then the newest codes and every shop (noindex).
        // `listed`: the code is in active results on an active shop at this instant, so its card counts views (render/views.js).
        const now = store.now();
        const recent = await Promise.all((await coupons.recentActive(12)).map(async (c) => {
            const merchant = await merchants.byId(c.merchant_id);
            return { coupon: c, merchant, listed: Boolean(merchant && merchant.status === 'active' && confidence.isActive(c, now)) };
        }));
        const shops = await merchants.listActive({ limit: 500 });
        const counts = await coupons.activeCounts(shops.map((m) => m.id));
        const list = shops.map((m) => ({ merchant: m, active: counts.get(m.id) || 0 }));
        send(req, res, 200, {
            title: `Search: ${q}`, decision: pageDecision('/', { indexable: false }), canonical: `${config.baseUrl}/`,
            feeds: [{ type: 'json', href: '/feed.json', title: 'New codes (JSON Feed)' }],
            feedLinks: FEED_TAGS,
            body: pages.home({ merchants: list, recent, q, results: await merchants.search(q), total: list.length, showcase: false }),
        }, { cacheable: true });
    });

    // The OpenVibe Companion browser extension (OpenVibers/OpenVibe.Extensions): what it does and sees, how to install it.
    function companionShowcase() {
        return showcase.hero({
            eyebrow: 'Browser extension · free and open source',
            title: 'The OpenVibe', accent: 'Companion',
            lede: 'For Chrome, Edge, Brave and Firefox. It finds coupon codes for the shop you are on and tries them for you when you ask. It never rewrites links or adds referral tags, so the creator or site that sent you keeps its credit.',
            actions: [{ label: 'Get the Companion', href: pages.COMPANION_RELEASE, primary: true }, { label: 'How to install it', href: '#install' }],
        }) + showcase.features({
            title: 'What it does',
            items: [
                { icon: 'ov:coupons', title: 'Codes for this shop', text: 'On a shop\'s site it lists the codes OpenVibe.Coupons knows for it, with restrictions, expiry and what people reported, best first.' },
                { icon: 'ov:check', title: 'Try these codes on this page', text: 'At checkout, one button types the codes into the shop\'s own coupon box, presses Apply and reads the total before and after. Codes reported not working are skipped; at most ten are tried.' },
                { icon: 'ov:food', title: 'Compare delivery apps', text: 'On DoorDash, Uber Eats, Grubhub, Seamless, Caviar or Instacart it opens the same restaurant on every app through OpenVibe.Food.', href: 'https://openvibe.food/delivery' },
                { icon: 'ov:rent', title: 'Rentals: keep them, check the rent', text: 'On Craigslist, Zillow and other listing sites, one click keeps the listing on your OpenVibe.Rent board, and another checks its rent against what the city usually costs.', href: 'https://openvibe.rent/in' },
                { icon: 'ov:reviews', title: 'Review sites: bring the rating', text: 'On Glassdoor, Indeed, Yelp, the BBB, Trustpilot, Google Maps or Tripadvisor, one click reads the rating the page shows and opens OpenVibe.Reviews to check and save it, beside that site\'s link.', href: 'https://openvibe.reviews' },
                { icon: 'ov:watch', title: 'Watch a page', text: 'Opens a watch on OpenVibe.Watch for the page, so you hear when a price, a stock line or a listing changes.', href: 'https://openvibe.watch' },
                { icon: 'ov:shield', title: 'No referral games', text: 'It never replaces affiliate tags, never adds its own, never opens tabs behind your back and never earns from your shopping.' },
            ],
        });
    }
    router.get('/companion', (req, res) => {
        send(req, res, 200, {
            title: 'The OpenVibe Companion browser extension', decision: pageDecision('/companion'), canonical: `${config.baseUrl}/companion`,
            description: 'A free, open-source extension for Chrome, Edge, Brave and Firefox: coupon codes for the shop you are on, tried when you ask, delivery apps compared, rentals kept on your board and review sites’ ratings brought to OpenVibe.Reviews. It never rewrites referral links.',
            styles: [showcase.STYLESHEET],
            body: companionShowcase() + pages.companion(),
        }, { cacheable: true });
    });

    router.get('/about', (req, res) => {
        send(req, res, 200, { title: 'How codes are labelled', decision: pageDecision('/about'), body: pages.about({ confidence }) }, { cacheable: true });
    });

    // ── Shops ───────────────────────────────────────────────
    async function merchantData(m, { offset, limit }) {
        const { rows, total } = await coupons.activeOfMerchant(m.id, { offset, limit });
        const active = await Promise.all(rows.map(async (c) => await coupons.view(c, { merchant: m })));
        return {
            merchant: { id: m.id, slug: m.slug, name: m.name, homepage_url: m.homepage_url, url: publication.merchantUrl(m),
                domains: (await merchants.domains(m)).map((d) => ({ host: d.host, include_subdomains: Boolean(d.include_subdomains), path_prefix: d.path_prefix || null })),
                hints: (await coupons.merchantHints(m.id)).map((x) => x.text) },
            coupons: active,
            // `total` counts every active code of the shop, not only this page; `next` is null on the last page.
            total, offset, limit,
            next: nextPage(`${config.baseUrl}/m/${encodeURIComponent(m.slug)}.json`, { offset, limit, shown: active.length, total }),
        };
    }

    async function visibleMerchant(req, res) {
        const m = await merchants.get(req.params.slug);
        if (!m || m.slug !== req.params.slug || m.status === 'pending') { notFound(req, res); return null; }
        if (m.status === 'disabled') { messagePage(req, res, 410, 'Gone', 'This shop is no longer listed.', { href: '/', label: 'All shops' }); return null; }
        return m;
    }

    router.get('/m/:slug.json', async (req, res) => {
        const m = await visibleMerchant(req, res);
        if (!m) return;
        const data = await merchantData(m, pageQuery(req.query));
        const decision = publication.merchantDecision(m, data.total);
        res.vary('Cookie'); res.vary('Authorization');
        res.set('Cache-Control', cache.htmlHeaders({ maxAge: 60 }));
        if (!decision.indexable) res.set('X-Robots-Tag', decision.robots);
        res.json({ ...data, indexability: { indexable: decision.indexable, reasons: decision.codes } });
    });

    router.get('/m/:slug', async (req, res) => {
        const m = await visibleMerchant(req, res);
        if (!m) return;
        const now = store.now();
        // The codes for the whole shop and the codes for one product are two tabs, and one tab opens at a time
        // (?tab=codes|deals|about). Every code shown is chosen, read and labelled at this one instant under the same
        // rules (coupons.storeSelection): the codes for the whole shop on their own, so no number of newer product
        // deals hides one; the product deals a page of twenty at a time, every one reachable; the counts true.
        const sel = await coupons.storeSelection(m.id, { isDeal: pages.isProductDeal, now, page: req.query.page, pageSize: shop.DEALS_PAGE });
        const viewAll = async (list) => await Promise.all(list.map(async (c) => await coupons.view(c, { merchant: m, now })));
        const codes = await viewAll(sel.codes);
        const deals = await viewAll(sel.deals);
        const total = sel.counts.codes + sel.counts.deals;
        const tab = pages.shopTab(req.query, [...codes, ...deals]);
        const dealsPage = sel.page;
        const dealsItems = tab === 'deals' ? await viewAll(sel.pageDeals) : [];
        const ended = tab === 'codes' ? await viewAll(await coupons.recentlyEnded(m.id, now)) : [];
        const decision = publication.merchantDecision(m, total);
        const flashMsg = FLASH[req.query.done] || null;
        // The success chart summarises every code of the shop: it sits under the codes and the product deals.
        const success = tab === 'about' ? null : await coupons.merchantWeeks(m.id);
        const domains = await merchants.domains(m);
        // What people reported about this shop's codes this week (one report per person and code).
        const reportsThisWeek = await coupons.merchantReportsSince(m.id, now - 7 * DAY);
        // A neighbour's fact about the shop (the latest price we observed for one of its products), when it has one.
        const price = tab === 'about' ? await ctx.facts.latestPrice(domains[0] && domains[0].host) : null;
        send(req, res, 200, {
            title: `${m.name} coupon codes`,
            description: total ? `${total} active code${total === 1 ? '' : 's'} for ${m.name}, with restrictions, expiry and people's reports.` : `No active codes for ${m.name} right now.`,
            decision, canonical: publication.merchantUrl(m), jsonLd: jsonLd(m, null),
            feeds: [{ type: 'rss', href: `/m/${m.slug}/feed.xml`, title: `${m.name} codes (RSS)` }],
            chart: true,
            // The best code is the first thing on the Codes tab and, for a shop with only product deals, on the
            // Product deals tab it opens on; the slim bar follows it on both.
            scripts: tab === 'codes' || (tab === 'deals' && !codes.length) ? [shop.STICKY_SCRIPT] : [],
            body: shop.storePage({
                m, domains, hints: await coupons.merchantHints(m.id), codes, deals, ended, reportsThisWeek, price,
                now, windowDays: confidence.WINDOW_DAYS,
                viewer: req.viewer, csrf: csrf(req), back: `/m/${m.slug}${tab === 'codes' ? '' : `?tab=${tab}`}${tab === 'deals' && dealsPage > 1 ? `&page=${dealsPage}` : ''}`, flashMsg, tab, success,
                counts: sel.counts, dealsItems, dealsPage,
                watching: await watches.isWatching(req.viewer.subject, m),
            }),
        }, { cacheable: !flashMsg });
    });

    router.post('/m/:slug/watch', B('coupons.watch'), form, async (req, res) => {
        if (!requireForm(req, res)) return;
        const m = await merchants.get(req.params.slug);
        if (!m || m.status !== 'active') return notFound(req, res);
        if (req.body.action === 'unwatch') await watches.unwatch(req.viewer.subject, m); else await watches.watch(req.viewer.subject, m);
        res.redirect(303, withFlash(`/m/${m.slug}`, req.body.action === 'unwatch' ? 'unwatched' : 'watching'));
    });

    // ── Codes ───────────────────────────────────────────────
    async function visibleCoupon(req, res) {
        const id = String(req.params.id || '');
        const c = COUPON_ID_RE.test(id) ? await coupons.get(id) : null;
        const m = c && await merchants.byId(c.merchant_id);
        if (!c || !m || m.status === 'pending' || c.review_state !== 'published') { notFound(req, res); return null; }
        if (c.status === 'disabled' || m.status === 'disabled') { messagePage(req, res, 410, 'Gone', 'This code was taken down.', { href: '/', label: 'All shops' }); return null; }
        return { c, m };
    }

    router.get('/c/:id.json', async (req, res) => {
        const found = await visibleCoupon(req, res);
        if (!found) return;
        const decision = publication.couponDecision(found.c, found.m);
        res.vary('Cookie'); res.vary('Authorization');
        res.set('Cache-Control', cache.htmlHeaders({ maxAge: 60 }));
        if (!decision.indexable) res.set('X-Robots-Tag', decision.robots);
        const weeks = await coupons.reportWeeks(found.c.id);
        res.json({ coupon: await coupons.view(found.c, { merchant: found.m }), report_weeks: weeks.weeks, report_weeks_from: weeks.from, merchant: { id: found.m.id, slug: found.m.slug, name: found.m.name, url: publication.merchantUrl(found.m) }, indexability: { indexable: decision.indexable, reasons: decision.codes } });
    });

    router.get('/c/:id', async (req, res) => {
        const found = await visibleCoupon(req, res);
        if (!found) return;
        const { c, m } = found;
        const v = await coupons.view(c, { merchant: m });
        const flashMsg = FLASH[req.query.done] || null;
        send(req, res, 200, {
            title: `${v.code} — ${v.title} at ${m.name}`,
            description: couponDescription(v, m),
            decision: publication.couponDecision(c, m), canonical: v.url, jsonLd: jsonLd(m, v),
            body: pages.couponPage({ v, m, history: await coupons.history(c.id), weeks: await coupons.reportWeeks(c.id), viewer: req.viewer, csrf: csrf(req), back: `/c/${c.id}`, flashMsg, now: store.now() }), chart: true,
        }, { cacheable: !flashMsg });
    });

    router.post('/c/:id/report', B('coupons.report.create'), form, async (req, res) => {
        if (!requireForm(req, res)) return;
        const back = safeBack(req.body.back, `/c/${req.params.id}`);
        try {
            const out = await reports.report(req.viewer, String(req.params.id), { outcome: req.body.outcome, reason: req.body.reason || null }, { channel: 'site' });
            const key = !out.deduplicated ? 'reported' : out.corrected ? 'report_corrected' : 'report_same';
            res.redirect(303, withFlash(back, key));
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            messagePage(req, res, err.status, err.status === 429 ? 'Slow down' : 'Could not record that', err.message, { href: back, label: 'Back' });
        }
    });

    // ── Submit ──────────────────────────────────────────────
    router.get('/submit', async (req, res) => {
        const m = typeof req.query.merchant === 'string' ? await merchants.get(req.query.merchant) : null;
        const values = m && m.status === 'active' ? { merchant: m.slug } : {};
        send(req, res, 200, {
            title: 'Submit a code', decision: pageDecision('/submit', { indexable: false }),
            body: pages.submitForm({ values, csrf: csrf(req), viewer: req.viewer, merchantName: values.merchant ? m.name : null }),
        });
    });

    router.post('/submit', B('coupons.coupon.submit'), form, async (req, res) => {
        if (!requireForm(req, res)) return;
        const b = req.body || {};
        const m = b.merchant ? await merchants.get(String(b.merchant)) : null;
        const body = {
            ...(m ? { merchant_id: m.id } : { url: /^https?:\/\//i.test(String(b.url || '')) ? b.url : undefined, host: /^https?:\/\//i.test(String(b.url || '')) ? undefined : b.url }),
            code: b.code, title: b.title, description: b.description, evidence_url: b.evidence_url || null,
            expires: b.expires || null, expiry_basis: b.expiry_basis === 'evidence' ? 'evidence' : 'submitter',
            restrictions: {
                min_spend: b.min_spend_amount ? { amount: b.min_spend_amount, currency: b.min_spend_currency } : null,
                categories: b.categories, new_customers_only: b.new_customers_only, regions: b.regions, other: b.restriction_other,
            },
            hint: b.hint,
        };
        const who = { actor: req.viewer.subject, kind: req.viewer.staff ? 'staff' : 'member', subject: req.viewer.subject };
        try {
            const out = await ctx.submitCode(who, body, {});
            send(req, res, out.duplicate ? 200 : 201, { title: 'Submitted', decision: pageDecision('/submit', { indexable: false }), body: pages.submitted(out) });
        } catch (err) {
            if (!(err instanceof ApiError) && err.name !== 'HostError') throw err;
            send(req, res, err.status || 422, {
                title: 'Submit a code', decision: pageDecision('/submit', { indexable: false }),
                body: pages.submitForm({ values: b, errs: [err.message], csrf: csrf(req), viewer: req.viewer, merchantName: m ? m.name : null }),
            });
        }
    });

    // ── Browser helper tokens ───────────────────────────────
    async function connectPage(req, res, status, extra = {}) {
        const list = req.viewer.kind === 'user' && req.viewer.subject ? await installs.list(req.viewer.subject) : [];
        send(req, res, status, {
            title: 'Connect the browser helper', decision: pageDecision('/connect-extension', { indexable: req.viewer.kind === 'anonymous' }),
            body: pages.connect({ viewer: req.viewer, installs: list, csrf: csrf(req), ...extra }),
        }, { cacheable: req.viewer.kind === 'anonymous' });
    }
    router.get('/connect-extension', async (req, res) => await connectPage(req, res, 200));
    router.post('/connect-extension', B('coupons.install.create'), form, async (req, res) => {
        if (!requireForm(req, res)) return;
        try {
            const created = await installs.create(req.viewer.subject, { label: req.body.label, scopes: req.body.scope_report ? [SCOPES.LOOKUP, SCOPES.REPORT] : [SCOPES.LOOKUP] });
            await connectPage(req, res, 201, { created });
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            await connectPage(req, res, err.status, { errs: [err.message] });
        }
    });
    router.post('/connect-extension/:id/revoke', form, async (req, res) => {
        if (!requireForm(req, res)) return;
        await installs.revoke(req.viewer.subject, String(req.params.id));
        res.redirect(303, '/connect-extension');
    });

    // The person's own list. Opening it makes its share row (the list has no row of its own, so this is the moment it
    // starts existing), at the person's default; the Share sheet then changes it (design 2026-11-06, step 6).
    router.get('/watching', async (req, res) => {
        if (!requireUser(req, res)) return;
        const subject = req.viewer.subject;
        const audience = await ensureShare(subject);
        send(req, res, 200, {
            title: 'Watching', decision: pageDecision('/watching', { indexable: false }), head: SHARE_HEAD,
            body: pages.watching({ merchants: await watches.list(subject), mine: true, audience, shareId: subject, csrf: csrf(req) }),
        });
    });

    router.post('/watching/defaults', form, async (req, res) => {
        if (!requireForm(req, res)) return;
        const audience = ['private', 'people', 'link', 'public'].includes(req.body.audience) ? req.body.audience : 'private';
        await ctx.sharing.setDefault(req.viewer.subject, audience, { applyAll: true })
            .catch((err) => ctx.log.warn('[Coupons] the watching default was not saved:', err.message));
        res.redirect(303, '/watching');
    });

    // One person's list, read by whoever holds the link or is on its Specific-people list. The id is its owner's
    // subject; a stranger never learns whether it exists (404), and a Specific-people list answers the gate.
    router.get('/watching/:id', async (req, res) => {
        const id = String(req.params.id || '');
        if (!SUBJECT_RE.test(id)) return notFound(req, res);
        const me = req.viewer.kind === 'user' && req.viewer.subject === id;
        const canView = me || await ctx.sharing.canView(req.viewer, id).catch(() => false);
        if (!canView) {
            const audience = await ctx.sharing.audienceOf(id).catch(() => null);
            if (audience === 'people') {
                const signedIn = req.viewer.kind === 'user';
                return send(req, res, 404, {
                    title: 'A watch list shared with specific people', decision: pageDecision('/watching', { indexable: false }), head: SHARE_HEAD,
                    body: pages.watchingGate({ id, signedInAs: signedIn ? (req.viewer.user && req.viewer.user.username) || '' : '', signInUrl: `/auth/login?next=${encodeURIComponent(req.originalUrl)}` }),
                });
            }
            return notFound(req, res);
        }
        // No row is Only me; a lookup that failed is not known (null), never read as Only me.
        const audience = await ctx.sharing.audienceOf(id).then((a) => a || 'private', () => null);
        send(req, res, 200, {
            title: 'Watched shops', decision: pageDecision('/watching', { indexable: false }), head: SHARE_HEAD,
            body: pages.watching({ merchants: await watches.list(id), mine: me, audience, shareId: id, csrf: me ? csrf(req) : null }),
        });
    });

    /** The person's share row, made at their default the first time they open their list. */
    // It answers null when the row cannot be read: who can open the list is then not known, never "Only me".
    async function ensureShare(subject) {
        let row;
        try { row = await ctx.sharing.shareOf(subject); } catch { return null; }
        if (row) return row.audience;
        const audience = await ctx.sharing.defaultOf(subject).catch(() => 'private');
        try {
            await ctx.sharing.register(subject, subject, audience);
            return audience;
        } catch {
            // Another request made the row first (at another audience), or the write failed: the row says, if any.
            try { const again = await ctx.sharing.shareOf(subject); return again ? again.audience : 'private'; } catch { return null; }
        }
    }

    // ── Staff ───────────────────────────────────────────────
    function requireStaff(req, res) {
        if (!requireUser(req, res)) return false;
        if (!req.viewer.staff) { messagePage(req, res, 403, 'Staff only', 'This page is for OpenVibe staff.'); return false; }
        return true;
    }
    async function staffPage(req, res, status = 200, extra = {}) {
        const pendingMerchants = await Promise.all((await merchants.pending()).map(async (m) => ({ ...m, domains: (await merchants.domains(m)).map((d) => d.host + (d.path_prefix || '')), codes: (await coupons.pendingOfMerchant(m.id)).length })));
        const pendingCoupons = await Promise.all((await coupons.pendingReview()).map(async (c) => {
            const m = await merchants.byId(c.merchant_id);
            const v = await coupons.view(c, { merchant: m });
            return { id: c.id, code: c.code, title: c.title, origin: c.origin, merchant: m ? m.name : '?', evidence: (v.evidence.find((e) => e.url) || {}).url || null };
        }));
        send(req, res, status, {
            title: 'Staff', decision: pageDecision('/staff', { indexable: false }),
            body: pages.staff({ pendingMerchants, pendingCoupons, holds: await ctx.importer.holds(), csrf: csrf(req), flashMsg: FLASH[req.query.done] || extra.flashMsg || null, errs: extra.errs }),
        });
    }
    function staffAction(fn) {
        return async (req, res) => {
            if (!requireStaff(req, res)) return;
            if (!checkCsrf(config, req.viewer, req.body && req.body.csrf)) return messagePage(req, res, 403, 'Form expired', 'Reload the page and try again.');
            try {
                const msg = await fn(req);
                await staffPage(req, res, 200, { flashMsg: msg });
            } catch (err) {
                if (!(err instanceof ApiError) && err.name !== 'HostError') throw err;
                await staffPage(req, res, err.status || 422, { errs: [err.message] });
            }
        };
    }
    router.get('/staff', async (req, res) => { if (requireStaff(req, res)) await staffPage(req, res); });
    router.post('/staff/merchants', B('coupons.moderate'), form, staffAction(async (req) => {
        const b = req.body;
        const m = await merchants.create({ name: b.name, domains: [{ host: b.host, include_subdomains: Boolean(b.include_subdomains), path_prefix: b.path_prefix || '' }] }, { status: 'active', actor: req.viewer.subject });
        await store.tx(async () => await coupons.syncMerchant(m));
        return `Added ${m.name}.`;
    }));
    router.post('/staff/merchants/:id/status', B('coupons.moderate'), form, staffAction(async (req) => {
        const m = await merchants.get(req.params.id);
        if (!m) throw new ApiError(404, 'merchant.not_found', 'no such shop');
        const after = await moderation.setMerchantStatus(m, req.body.status, { actor: req.viewer.subject });
        return `${after.name} is now ${after.status}.`;
    }));
    router.post('/staff/coupons/:id/approve', B('coupons.moderate'), form, staffAction(async (req) => {
        const c = await coupons.get(req.params.id);
        if (!c) throw new ApiError(404, 'coupon.not_found', 'no such code');
        const m = await merchants.byId(c.merchant_id);
        if (m.status !== 'active') throw new ApiError(409, 'merchant.not_active', 'approve the shop first');
        await coupons.approve(c, { actor: req.viewer.subject });
        return `Published ${c.code}.`;
    }));
    router.post(['/staff/coupons/status', '/staff/coupons/:id/status'], B('coupons.moderate'), form, staffAction(async (req) => {
        const c = await coupons.get(req.params.id || req.body.id);
        if (!c) throw new ApiError(404, 'coupon.not_found', 'no such code');
        const after = await coupons.setStatus(c, req.body.status, { actor: req.viewer.subject, note: req.body.note });
        return `${c.code} is now ${pages.STATUS_LABEL[after.status].toLowerCase()}.`;
    }));

    return { router, notFound };
}

module.exports = { createPublicRoutes };
