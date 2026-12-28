'use strict';

/**
 * Page shell. Every page is server-rendered through openvibe-publishing/layout (openvibe-shared/shell
 * page()) and is complete without JavaScript:
 *   - <head>: title, description, canonical and robots from the indexability gate's decision
 *     (there is no default that makes a page indexable), Open Graph, JSON-LD built from real
 *     fields only, feed links, the shared app icon, the site stylesheet and the boost marker
 *   - the OpenVibe Frame: theme-loader, web runtime, navbar and footer from the Network
 *     (progressive), a <noscript> navigation bar and the server-rendered shared footer
 *   - no script of Coupons' own beyond the navbar init: copying a code is plain text selection
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const layout = require('openvibe-publishing/layout');
const frame = require('openvibe-shared/frame');
const { foldBlock } = require('./short');
const ovServe = require('openvibe-shared/serve');
const sharedSeo = require('openvibe-shared/seo');

/**
 * The page's JSON-LD in one script: every node in one @graph, so a page carries exactly one JSON-LD script.
 * The nodes keep their own fields; only their own @context goes, because the graph carries it once.
 */
const oneGraph = (nodes, { siteUrl } = {}) => {
    const graph = [...nodes, ...siteNodes(siteUrl)].filter(Boolean).map((n) => { const c = { ...n }; delete c['@context']; return c; });
    return [{ '@context': 'https://schema.org', '@graph': graph }];
};

/**
 * Every page names OpenVibe's Organization and the site it belongs to (openvibe-shared/seo, the owner 12-27). Shared adds
 * them to a page that names neither, but into an existing @graph with their own @context; a graph that already names
 * both is left as it is, so the graph names them here, from the same builders and the same public directory entry.
 */
function siteNodes(siteUrl) {
    if (!siteUrl) return [];
    let origin = '';
    try { origin = new URL(siteUrl).origin; } catch { return []; }
    let site = null;
    try {
        const dir = JSON.parse(fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/seo')), 'crawl-sites.json'), 'utf8'));
        site = (dir.sites || []).find((s) => { try { return new URL(s.url).origin === origin; } catch { return false; } }) || null;
    } catch { site = null; }
    return [sharedSeo.jsonLd.organization(), ...(site ? [sharedSeo.jsonLd.website({ name: SITE_NAME, url: `${origin}/`, description: site.description })] : [])];
}

const NETWORK_URL = 'https://openvibe.network';
const SITE_NAME = 'OpenVibe.Coupons';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const NAV = [
    { label: 'Shops', href: '/', icon: 'ticket' },
    { label: 'Submit a code', href: '/submit', icon: 'plus' },
    { label: 'Browser extension', href: '/companion' },
];
// The phone app bar (Shared 4.20): the shops, submitting a code, what you watch, how codes are labelled.
const APP_BAR = (signedIn) => [
    { label: 'Shops', href: '/', icon: 'ticket' },
    { label: 'Submit', href: '/submit', icon: 'plus' },
    signedIn ? { label: 'Watching', href: '/watching', icon: 'bell' } : { label: 'How it works', href: '/about', icon: 'info' },
];

const hashes = new Map();
function assetVersion(rel) {
    if (hashes.has(rel)) return hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing asset */ }
    hashes.set(rel, v);
    return v;
}
const asset = (rel) => `/${rel}?v=${assetVersion(rel)}`;

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in place only
// between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

/**
 * o: title, description, decision (required), canonical, summary, facts, updated, url, jsonLd [],
 *    feeds [{ type, href, title }], body (HTML), viewer, config, path, bodyClass
 */
// The Markdown twin of this page (openvibe-shared/agent-layer): the head names it, so a reader that
// already has the HTML finds the twin from it. The twin's address is this page's own address + '.md'.
const agentHeadTags = (o) => {
    const canonical = o.canonical || (o.config && o.config.baseUrl ? `${o.config.baseUrl}${String(o.path || '/').split('?')[0]}` : null);
    return canonical ? require('openvibe-shared/agent-layer').linkHeaderTags(canonical, '/llms.txt').head : '';
};
function renderPage(o) {
    if (!o.decision) throw new TypeError('renderPage needs the gate decision');
    const viewer = o.viewer || { kind: 'anonymous' };
    const signedIn = viewer.kind === 'user';
    const loginNext = encodeURIComponent(o.path || '/');
    const nav = {
        service: 'coupons',
        apiBase: NETWORK_URL,
        links: NAV.map((l) => ({ label: l.label, href: l.href, ...(l.icon ? { icon: l.icon } : {}) })),
        appBar: APP_BAR(signedIn),
        history: { type: 'page', title: o.title || SITE_NAME },
        silentLogin: `${o.config.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        loginUrl: '/auth/login?next={path}',   // filled from the current page (boost moves between pages)
        logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
        notificationsRealtime: true,   // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
    };
    // This site's own account links live in the shared navbar's account menu (the page's account
    // bar below is only for visitors without JavaScript).
    if (signedIn) nav.menu = { before: [{ label: 'Watching', href: '/watching', icon: 'bell' }, { label: 'Connected browsers', href: '/connect-extension', icon: 'puzzle' }, ...(viewer.staff ? [{ label: 'Staff', href: '/staff', icon: 'shield' }] : [])] };
    const footer = { service: 'coupons', variant: 'auto', path: o.path, mount: '#ov-footer', brandName: SITE_NAME, updates: '/updates' };   // full on the front page only (Shared 4.19)
    const account = signedIn
        ? `<a href="/watching">Watching</a> · <a href="/connect-extension">Connected browsers</a>${viewer.staff ? ' · <a href="/staff">Staff</a>' : ''} · <a href="/auth/logout?next=${loginNext}">Sign out</a>`
        : `<a href="/auth/login?next=${loginNext}">Sign in with OpenVibe</a>`;
    // The front page's title says what the site is (search results show it); every other page is "<page> · OpenVibe.Coupons",
    // with the suffix appended only when the whole title fits the 60-char budget (a long merchant name keeps
    // its full text instead of a clipped suffix). Whitespace is normalized before measuring: the head renders
    // single-spaced titles, so a double space in a merchant name, coupon title or search query must not by
    // itself push an exactly-fitting title over the budget and strip the brand.
    const titleText = o.title ? o.title.replace(/\s+/g, ' ').trim() : '';
    const pageTitle = o.title
        ? (titleText.length + SITE_NAME.length + 3 <= 60 ? `${titleText} · ${SITE_NAME}` : titleText)
        : o.path === '/' ? `${SITE_NAME}: Promo Codes & Coupons, Expiry Checked` : SITE_NAME;
    return layout.renderDocument({
        site: 'coupons',
        siteName: SITE_NAME,
        title: pageTitle,
        description: o.description || 'Promo codes and coupons with merchant matching, restrictions, honest expiry and people\'s validity reports.',
        canonical: o.canonical,
        // The head names the page's own Markdown twin (openvibe-shared/agent-layer).
        // The rules that show the picked block of a pick block are written for the page, because there is one per block.
        head: [o.feedLinks, o.head, agentHeadTags(o), ...(o.inlineStyles || []).map((css) => `<style>${css}</style>`)].filter(Boolean).join('\n'),
        decision: o.decision,
        // The AI-readable summary (publishing v1.3.0): given one, the shell emits the ai-summary meta
        // and a WebPage JSON-LD tag from these real fields; with none it emits neither.
        summary: o.summary,
        styles: [...(o.styles || []), 'kit.css', ...(o.chart ? ['kit-data.css'] : [])],   // shared style names; kit-data.css is the chart's look
        scripts: [`<script src="${ovServe.url('kit-web.js')}" defer></script>`, ...(o.chart ? [`<script src="${ovServe.url('kit-data-web.js')}" defer></script>`] : []), ...(o.scripts || [])],   // the kit's behaviour; the page works without it
        facts: o.facts,
        updated: o.updated,
        url: o.url,
        type: 'website',
        jsonLd: o.jsonLd,
        feeds: o.feeds,
        navbar: nav,
        footer,
        navLinks: NAV,
        home: '/',
        css: asset('css/coupons.css'),
        release: RELEASE,
        account,
        body: o.body,
        // The shipped list is a part a reader rarely needs: a fold on a phone, the section it was where there is room.
        shipped: o.path === '/' ? foldBlock({ id: 'shipped', head: `<h2 id="cp-shipped-h">Recently shipped on ${SITE_NAME}</h2>`, html: frame.shipped({ service: 'coupons', title: `Recently shipped on ${SITE_NAME}` }) }) : '',
        bodyClass: o.bodyClass,
    });
}

module.exports = { renderPage, asset, assetVersion, setRelease, SITE_NAME, NETWORK_URL, oneGraph };
