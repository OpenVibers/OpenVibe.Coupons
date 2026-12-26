'use strict';

/**
 * OpenVibe.Coupons' list for the one shared network feed (feed coverage v2, plan section 10c):
 * the newest public, published, active, non-expired coupon codes as feed.item@1 items, plus explicit
 * `withdrawn` and `restored` lists for Network's site-feeds reader.
 *
 * Eligibility is the site's own active-results rule (domain/coupons.js ACTIVE_SQL): review_state
 * 'published', an active merchant, status not expired or disabled, and a known expiry still in the
 * future at this instant. QA-authored coupons (Network users.is_test, cached in test_subject) are
 * left out without exposing any identity, and the public feed preserves DealNews' required "via
 * DealNews" credit while keeping browser-extension callers from receiving extension-excluded codes.
 *
 * Lifecycle: every code actually served is recorded in coupon_feed_publications (id + withdrawal
 * flag only). Inactive tracked codes are returned in withdrawn (oldest, middle, last, below the page
 * window and empty feed), with a durable receipt that is never cleared by another reader's GET; a
 * republished code outside the page is returned in restored at its original timestamp, in any reader
 * order. Still-public history tied at a page edge is never evicted or withdrawn. ETag is computed
 * after the full response, 304 only on a matching conditional request, and database failures answer
 * 503 feed.unavailable with no-store.
 */
const crypto = require('crypto');
const { FEED_PATH } = require('openvibe-shared/feed-source');
const { ACTIVE_SQL } = require('./domain/coupons');
const { POLICIES, attributionOf, hidesFromExtension } = require('./domain/source-policy');

const ORIGIN = 'https://openvibe.coupons';
const COUPON_ID_RE = /^cpn_[0-9A-HJKMNP-TV-Z]{26}$/;
const TITLE_MAX = 300;
const TEXT_MAX = 280;
const STATUS_WORD = Object.freeze({
    unknown: 'Validity unknown',
    reported_working: 'Reported working',
    reported_failed: 'Reported not working',
});

// QA-only coupons are excluded in SQL so Network receives no system row for them and no author identity leaves.
// Durable qa flags survive account erasure; legacy rows also match the current test_subject cache. A coupon created
// by QA becomes eligible again when it has an independent non-QA live source (mixed evidence is not hidden), while
// QA evidence added to an independently authored coupon does not hide it.
const QA_AUTHORED = `(c.qa IS NOT FALSE OR EXISTS (SELECT 1 FROM test_subject ts WHERE ts.subject = c.created_by))`;
const INDEPENDENT_EVIDENCE = `EXISTS (
    SELECT 1 FROM coupon_sources qs
    WHERE qs.coupon_id = c.id AND qs.removed_at IS NULL AND qs.qa IS FALSE
      AND NOT EXISTS (SELECT 1 FROM test_subject ts WHERE ts.subject = qs.submitted_by)
)`;
const NOT_TEST_AUTHORED = `NOT (${QA_AUTHORED} AND NOT ${INDEPENDENT_EVIDENCE})`;
const FEED_WHERE = `${ACTIVE_SQL} AND ${NOT_TEST_AUTHORED}`;
// Policy source keys whose terms allow extension delivery (the same rule as mayReachExtension in source-policy).
const EXTENSION_KEYS = Object.freeze(Object.entries(POLICIES).filter(([, p]) => p.extension === true).map(([key]) => key));
// Filter extension-excluded codes in SQL before LIMIT so a browser extension still gets a full page of eligible codes.
const EXTENSION_WHERE = `(NOT @extension OR (
    EXISTS (SELECT 1 FROM coupon_sources s WHERE s.coupon_id = c.id AND s.removed_at IS NULL)
    AND NOT EXISTS (
        SELECT 1 FROM coupon_sources s
        WHERE s.coupon_id = c.id AND s.removed_at IS NULL
          AND s.kind NOT IN ('member','staff')
          AND s.merchant_evidence <> 1
          AND (s.source_key IS NULL OR NOT (s.source_key = ANY(@extension_keys)))
    )
))`;

const COLUMNS = `c.id, c.code, c.title, c.description, c.status, c.expires_at, c.expires_precision,
        c.last_report_at, c.last_worked_at, c.last_failed_at,
        c.created_at, c.updated_at, m.name AS merchant_name, m.status AS merchant_status`;
const FEED_SQL = `SELECT ${COLUMNS}
    FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id
    WHERE ${FEED_WHERE} AND ${EXTENSION_WHERE}
    ORDER BY c.created_at DESC, c.updated_at DESC, c.id DESC
    LIMIT @limit`;
const FEED_BY_IDS_SQL = `SELECT ${COLUMNS}
    FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id
    WHERE c.id = ANY(@ids) AND ${FEED_WHERE} AND ${EXTENSION_WHERE}
    ORDER BY c.created_at DESC, c.updated_at DESC, c.id DESC`;
const RESTORED_SQL = `SELECT ${COLUMNS}
    FROM coupon_feed_publications p
    JOIN coupons c ON c.id = p.source_id
    JOIN coupon_merchants m ON m.id = c.merchant_id
    WHERE p.withdrawn = true AND ${FEED_WHERE} AND ${EXTENSION_WHERE}
    ORDER BY c.created_at DESC, c.updated_at DESC, c.id DESC`;
const RESTRICTIONS_SQL = `SELECT coupon_id, kind, value, amount_minor, currency
    FROM coupon_restrictions WHERE coupon_id = ANY(@ids) ORDER BY id`;
const SOURCES_SQL = `SELECT coupon_id, kind, merchant_evidence, source_key
    FROM coupon_sources WHERE coupon_id = ANY(@ids) AND removed_at IS NULL ORDER BY id`;
const TRACK_SQL = `INSERT INTO coupon_feed_publications (source_id, created_at)
    SELECT t.id, @now FROM unnest(@ids::text[]) AS t(id)
    ON CONFLICT (source_id) DO NOTHING`;
// One statement derives inactive tracked rows and marks their receipt: an expiry racing the read is never announced
// without leaving withdrawable/restorable state behind.
const MARK_WITHDRAWN_SQL = `WITH inactive AS (
    SELECT p.source_id
    FROM coupon_feed_publications p
    WHERE NOT EXISTS (
        SELECT 1 FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id
        WHERE c.id = p.source_id AND ${FEED_WHERE}
    )
), marked AS (
    UPDATE coupon_feed_publications p
    SET withdrawn = true
    FROM inactive i
    WHERE p.source_id = i.source_id AND p.withdrawn = false
)
SELECT source_id FROM inactive ORDER BY source_id ASC`;

function stripHtml(v) {
    return String(v == null ? '' : v)
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' ');
}

/** Plain, bounded public text: no markup, control characters or run-on whitespace. */
function clean(v, max) {
    return stripHtml(v)
        .replace(/^\s*(?:suggested\s+)?promotional\s+copy\s*:\s*/i, '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
        .trim();
}

/** A database timestamp (epoch ms or ISO text) as epoch ms, or null when it is not a real date. */
function timeOf(v) {
    if (v == null || v === '') return null;
    let ms;
    if (typeof v === 'number' || typeof v === 'bigint') ms = Number(v);
    else {
        const s = String(v).trim();
        ms = /^-?\d+$/.test(s) ? Number(s) : Date.parse(s);
    }
    return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : null;
}

function clampLimit(value) {
    if (value === undefined || value === null || value === '') return 50;
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(100, Math.max(1, Math.trunc(n))) : 50;
}

/** UTC date+time; seconds/milliseconds only when nonzero (or asked for), never more precision than the value has. */
function utcText(ms, { seconds = false, millis = false } = {}) {
    const iso = new Date(ms).toISOString();
    const body = iso.slice(0, 19);
    const frac = iso.slice(19, 23);
    const nonzeroSeconds = body.slice(17, 19) !== '00';
    if (millis) {
        if (!nonzeroSeconds && frac === '.000') return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
        return `${body.replace('T', ' ')}${frac === '.000' ? '' : frac} UTC`;
    }
    const withSeconds = seconds && nonzeroSeconds;
    return `${(withSeconds ? body : iso.slice(0, 16)).replace('T', ' ')} UTC`;
}

/** Report times are public to the hour (domain/coupons.js view); the feed must not expose finer report times. */
function hourFloor(ms) {
    return Math.floor(ms / 3600000) * 3600000;
}

function statusLine(row) {
    const base = STATUS_WORD[row.status];
    if (!base) return '';
    let ms = timeOf(row.last_report_at);
    if (ms == null && row.status === 'reported_working') ms = timeOf(row.last_worked_at);
    if (ms == null && row.status === 'reported_failed') ms = timeOf(row.last_failed_at);
    return ms == null ? `${base}.` : `${base}. Last report ${utcText(hourFloor(ms))}.`;
}

/** Precise stated expiry: date-only precision says so; an instant keeps hour/minute/second/fraction UTC. */
function expiryLine(expiresMs, precision) {
    if (expiresMs == null) return 'Expiry unknown.';
    if (precision === 'date') return `Expires ${new Date(expiresMs).toISOString().slice(0, 10)} (end of day UTC).`;
    return `Expires ${utcText(expiresMs, { seconds: true, millis: true })}.`;
}

/** Bounded text keeping both ends (the distinguishing part of a shop or offer name) when shortened. */
function shorten(v, max) {
    const s = clean(v, 1000);
    if (max <= 0) return '';
    if (s.length <= max) return s;
    if (max <= 2) return s.slice(0, max);
    const head = Math.ceil((max - 1) / 2);
    const tail = max - 1 - head;
    return `${s.slice(0, head).trimEnd()}…${s.slice(s.length - tail).trimStart()}`;
}

/** Identity of one code, keeping distinguishing code ends, offer and shop visible even when bounded. */
function fitIdentity(code, offer, shop, max) {
    const sep = ' — ';
    const full = `${code}${sep}${offer} (${shop})`;
    if (full.length <= max) return full;
    if (max < 12) return shorten(code, Math.max(1, max));
    // Keep both ends of a long code so same-prefix codes with distinct suffixes stay distinct in titles.
    const cMax = Math.max(1, Math.min(code.length, Math.max(12, Math.floor(max * 0.35))));
    const c = shorten(code, cMax);
    const overhead = c.length + sep.length + 3;
    if (max <= overhead + 2) return clean(`${c}${sep}${offer}`, max);
    const budget = max - overhead;
    let sLen = Math.max(1, Math.min(shop.length, Math.max(4, Math.round(budget * 0.4))));
    let oLen = Math.max(1, Math.min(offer.length, budget - sLen));
    if (oLen < Math.min(offer.length, 4) && budget > 2) {
        oLen = Math.min(offer.length, Math.min(4, budget - 1));
        sLen = Math.max(1, budget - oLen);
    }
    let o = shorten(offer, Math.max(1, oLen));
    let s = shorten(shop, Math.max(1, Math.min(shop.length, sLen)));
    let unused = budget - o.length - s.length;
    if (unused > 0 && o.length < offer.length) o = shorten(offer, o.length + unused);
    unused = budget - o.length - s.length;
    if (unused > 0 && s.length < shop.length) s = shorten(shop, s.length + unused);
    const out = `${c}${sep}${o} (${s})`;
    return out.length <= max ? out : clean(out, max);
}

const TERM_PRIORITY = ['new_customers_only', 'region', 'min_spend', 'other', 'category'];
const MORE_TERMS = 'Full terms on offer page.';

/** Material eligibility outranks long category lists. Never imply a shortened list is the complete offer. */
function fitTerms(terms, max) {
    const all = terms.join('; ');
    if (all.length <= max) return all;
    if (max < MORE_TERMS.length) return clean(all, max);
    const visible = [];
    let used = 0;
    for (const term of terms) {
        const budget = max - used - MORE_TERMS.length - 2;
        if (budget <= 0) break;
        if (term.length <= budget) {
            visible.push(term);
            used += term.length + 2;
        } else if (!term.startsWith('Category:') && budget >= 24) {
            visible.push(clean(term, budget - 1).replace(/\s+\S*$/, '') + '…');
            break;
        }
    }
    return [...visible, MORE_TERMS].join('; ');
}

function offerTerms(coupons, rows) {
    if (!coupons || typeof coupons.restrictionsText !== 'function') return [];
    return TERM_PRIORITY.flatMap((kind) => {
        const entries = rows.filter((row) => row.kind === kind);
        if (!entries.length) return [];
        if (kind === 'region') return [`Region: ${entries.map((row) => row.value).join(', ')}`];
        return entries.map((row) => clean(coupons.restrictionsText([row]).replace(/\n+/g, ' '), 300)).filter(Boolean);
    });
}

/**
 * Title facts in Network/Hub card order: credit and terms come before report status/expiry, and the first 120
 * characters (what a grouped deal row shows) fit the identity, mandatory attribution and all actionable terms that
 * can fit (shortening identity before dropping terms). Distinct codes keep their distinguishing ends.
 */
function buildTitle(code, offer, shop, { credit = '', restrictions = [], status = '', expiry = '' } = {}) {
    const MIN_IDENTITY = 8;
    const cr = clean(credit, 40);
    const st = clean(status, 64);
    const ex = clean(expiry, 56);
    const creditLen = cr ? cr.length + 3 : 0;
    const terms = fitTerms(restrictions, 120 - creditLen - MIN_IDENTITY - 3);
    let identityBudget = Math.max(MIN_IDENTITY, 120 - creditLen - (terms ? terms.length + 3 : 0));
    const tail = [cr, terms, st, ex].filter(Boolean);
    const tailLen = tail.length ? tail.join(' · ').length + 3 : 0;
    identityBudget = Math.max(8, Math.min(identityBudget, TITLE_MAX - tailLen));
    const identity = fitIdentity(code, offer, shop, identityBudget);
    let title = [identity, cr, terms, st, ex].filter(Boolean).join(' · ');
    // Single cards have the full 300 characters: when the grouped first 120 shortened the identity, add the full
    // code/offer/shop after the card facts when there is room (keeping status/expiry before the expansion).
    const fullIdentity = `${clean(code, 64)} — ${clean(offer, 140)} (${clean(shop, 100)})`;
    if (identity !== fullIdentity) {
        if (title.length + 3 + fullIdentity.length <= TITLE_MAX) title += ` · ${fullIdentity}`;
        else if (title.length + 3 + code.length <= TITLE_MAX) title += ` · ${code}`;
    }
    return clean(title, TITLE_MAX);
}

/** Text keeps attribution and all actionable terms ahead of description, with status and actual expiry inside 280. */
function buildText({ head, status, expiry, credit, restrictions, description }) {
    const cr = clean(credit, 40);
    const st = clean(status, 64);
    const ex = clean(expiry, 56);
    const fixed = [cr, st, ex].filter(Boolean).join(' ');
    const roomForTerms = Math.min(240, TEXT_MAX - fixed.length - (fixed ? 1 : 0));
    const terms = fitTerms(restrictions, roomForTerms);
    const body = [cr, terms, st, ex].filter(Boolean).join(' ');
    const identity = clean(head, Math.min(56, TEXT_MAX - body.length - (body ? 1 : 0)));
    let text = [identity, body].filter(Boolean).join(' ');
    if (description && text.length < TEXT_MAX) {
        const room = TEXT_MAX - text.length - 1;
        if (room > 0) {
            const d = clean(description, Math.min(140, room));
            if (d) text += ` ${d}`;
        }
    }
    return clean(text, TEXT_MAX);
}

/** Rows from the active query → feed.item@1 objects; malformed rows are skipped, never thrown. */
function feedItems(rows, { coupons = null, publication = null, restrictionsByCoupon = new Map(), sourcesByCoupon = new Map() } = {}) {
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || !COUPON_ID_RE.test(String(row.id || '')) || row.merchant_status !== 'active') continue;
        if (!Object.hasOwn(STATUS_WORD, row.status)) continue;
        const code = clean(row.code, 64);
        const offer = clean(row.title, 140);
        const shop = clean(row.merchant_name, 100);
        if (!code || !offer || !shop) continue;
        const atMs = timeOf(row.created_at) ?? timeOf(row.updated_at);
        if (atMs == null) continue;
        const expiresMs = row.expires_at == null ? null : timeOf(row.expires_at);
        if (row.expires_at != null && expiresMs == null) continue;
        let url;
        try {
            url = publication && typeof publication.couponUrl === 'function' ? publication.couponUrl(row) : `${ORIGIN}/c/${row.id}`;
            if (!url) continue;
        } catch { continue; }
        const restrictions = restrictionsByCoupon instanceof Map ? restrictionsByCoupon.get(row.id) || [] : [];
        const terms = offerTerms(coupons, restrictions);
        const description = clean(row.description || '', 320);
        const sources = sourcesByCoupon instanceof Map ? sourcesByCoupon.get(row.id) || [] : [];
        const attribution = attributionOf(sources);
        const credit = attribution ? `Code via ${attribution.text}.` : '';
        const status = statusLine(row);
        const expiry = expiryLine(expiresMs, row.expires_precision);
        const title = buildTitle(code, offer, shop, { credit, restrictions: terms, status, expiry });
        if (!title) continue;
        const head = `${shop} coupon code ${code}.`;
        const text = buildText({ head, status, expiry, credit, restrictions: terms, description });
        out.push({ id: row.id, type: 'coupon', kind: 'deal', title, text, url, at: new Date(atMs).toISOString() });
    }
    return out;
}

async function mapsFor(q, ids) {
    const restrictionsByCoupon = new Map();
    const sourcesByCoupon = new Map();
    const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && COUPON_ID_RE.test(id)))];
    if (!unique.length) return { restrictionsByCoupon, sourcesByCoupon };
    for (const r of await q.restrictions.all({ ids: unique })) {
        if (!restrictionsByCoupon.has(r.coupon_id)) restrictionsByCoupon.set(r.coupon_id, []);
        restrictionsByCoupon.get(r.coupon_id).push(r);
    }
    for (const r of await q.sources.all({ ids: unique })) {
        if (!sourcesByCoupon.has(r.coupon_id)) sourcesByCoupon.set(r.coupon_id, []);
        sourcesByCoupon.get(r.coupon_id).push(r);
    }
    return { restrictionsByCoupon, sourcesByCoupon };
}

function sortByAt(items) {
    items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return items;
}

function createCouponsFeed({ store, coupons, publication, testSubjects = null, log = console } = {}) {
    const { db } = store;
    const q = {
        newest: db.prepare(FEED_SQL),
        byIds: db.prepare(FEED_BY_IDS_SQL),
        restored: db.prepare(RESTORED_SQL),
        restrictions: db.prepare(RESTRICTIONS_SQL),
        sources: db.prepare(SOURCES_SQL),
        track: db.prepare(TRACK_SQL),
        markWithdrawn: db.prepare(MARK_WITHDRAWN_SQL),
    };

    /** A cold identity outage or missing Network grant has no authoritative QA list yet: fail closed. */
    function qaReady() {
        if (!testSubjects) return true;
        if (typeof testSubjects.isReady === 'function') return testSubjects.isReady();
        if (typeof testSubjects.status === 'function') {
            const s = testSubjects.status();
            return Boolean(s && s.ready);
        }
        return false;
    }

    async function list({ limit = 50 } = {}) {
        const n = clampLimit(limit);
        const rows = await q.newest.all({ now: store.now(), limit: n, extension: false, extension_keys: EXTENSION_KEYS });
        const ids = rows.map((r) => r && r.id).filter((id) => typeof id === 'string' && COUPON_ID_RE.test(id));
        const maps = await mapsFor(q, ids);
        return sortByAt(feedItems(rows, { coupons, publication, ...maps })).slice(0, n);
    }

    async function serve({ limit = 50, extension = false } = {}) {
        if (!qaReady()) throw new Error('QA identity list is not ready');
        const n = clampLimit(limit);
        const now = store.now();
        return await store.tx(async () => {
            const pageRows = await q.newest.all({ now, limit: n, extension, extension_keys: EXTENSION_KEYS });
            const candidateIds = [...new Set((Array.isArray(pageRows) ? pageRows : [])
                .map((r) => String(r && r.id || ''))
                .filter((id) => COUPON_ID_RE.test(id)))];
            // Record page candidates before the withdrawal query: a code that expires or turns private between
            // the page read and the check is still explicitly withdrawn for Network.
            if (candidateIds.length) await q.track.run({ ids: candidateIds, now });
            const inactive = await q.markWithdrawn.all({ now });
            const withdrawnIds = [...new Set((Array.isArray(inactive) ? inactive : [])
                .map((r) => String(r && r.source_id || ''))
                .filter((id) => COUPON_ID_RE.test(id)))].sort();
            const wkeys = new Set(withdrawnIds);
            // One authoritative current read of the page candidates decides items after the withdrawal pass.
            const currentRows = candidateIds.length ? await q.byIds.all({ ids: candidateIds, now, extension, extension_keys: EXTENSION_KEYS }) : [];
            const restoredRows = await q.restored.all({ now, extension, extension_keys: EXTENSION_KEYS });
            const itemCandidateIds = (Array.isArray(currentRows) ? currentRows : []).map((r) => String(r && r.id || ''));
            const restoredIds = (Array.isArray(restoredRows) ? restoredRows : []).map((r) => String(r && r.id || ''));
            const maps = await mapsFor(q, [...itemCandidateIds, ...restoredIds, ...(extension ? withdrawnIds : [])]);
            const hidden = extension ? (id) => hidesFromExtension(maps.sourcesByCoupon.get(id) || []) : () => false;
            const items = sortByAt(feedItems(currentRows, { coupons, publication, ...maps })
                .filter((it) => !wkeys.has(it.id) && !hidden(it.id))).slice(0, n);
            const served = new Set(items.map((it) => it.id));
            const restored = sortByAt(feedItems(restoredRows, { coupons, publication, ...maps })
                .filter((it) => !served.has(it.id) && !wkeys.has(it.id) && !hidden(it.id)));
            const withdrawn = withdrawnIds.filter((id) => !hidden(id)).map((id) => ({ id, type: 'coupon' }));
            return { items, withdrawn, restored };
        });
    }

    async function handler(req, res) {
        const extension = Boolean((req && req.viewer && req.viewer.kind === 'install')
            || /^[a-z][a-z-]*-extension:\/\//i.test(String(req && typeof req.get === 'function' ? req.get('origin') : '')));
        res.set({
            'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff', Vary: 'Origin, Authorization',
            'CDN-Cache-Control': 'no-store', 'Cloudflare-CDN-Cache-Control': 'no-store',
        });
        const limit = clampLimit(req && req.query && req.query.limit);
        let out;
        try {
            out = await serve({ limit, extension });
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] coupons: ${err && err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        const body = JSON.stringify({
            site: 'coupons', site_name: 'Coupons',
            items: out.items, withdrawn: out.withdrawn, restored: out.restored,
        });
        // Anonymous and browser-extension answers have separate validators and caches even when their bodies
        // coincide; an extension answer is private and never stored by a shared cache on 200 or 304.
        const scope = extension ? 'extension' : 'anonymous';
        const tag = `"${crypto.createHash('sha1').update(`${scope}\n${body}`).digest('base64url').slice(0, 27)}"`;
        res.set({ 'Cache-Control': extension ? 'private, no-store' : 'public, max-age=60', ETag: tag });
        const inm = String((req.get && req.get('if-none-match')) || '').replace(/^W\//, '');
        if (inm && inm === tag) return res.status(304).end();
        const generated = typeof store.now === 'function' ? new Date(store.now()).toISOString() : new Date().toISOString();
        return res.status(200).send(`${body.slice(0, -1)},"generated_at":"${generated}"}`);
    }

    return { list, serve, handler };
}

module.exports = { createCouponsFeed, feedItems, clean, clampLimit, FEED_PATH, ORIGIN };
