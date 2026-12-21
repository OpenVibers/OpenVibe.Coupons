'use strict';

/**
 * OpenVibe.Coupons' list for the one shared network feed (feed coverage v2, plan section 10c):
 * the newest public, published, active, non-expired coupon codes as feed.item@1 items. Network's
 * server/feed/site-feeds.js reads GET /api/v1/feed/public from every open site the same way.
 *
 * Eligibility is the site's own active-results rule (domain/coupons.js ACTIVE_SQL): review_state
 * 'published', an active merchant, status not expired or disabled, and a known expiry still in the
 * future at this instant. Only public fields are mapped: the code, the offer title, its public
 * description and restrictions, the merchant's name, the honest status wording and the stated
 * expiry. Never a submitter, reporter, install, source/evidence URL or internal row field.
 */
const { FEED_PATH } = require('openvibe-shared/feed-source');
const { ACTIVE_SQL } = require('./domain/coupons');

const ORIGIN = 'https://openvibe.coupons';
const COUPON_ID_RE = /^cpn_[0-9A-HJKMNP-TV-Z]{26}$/;
const STATUS_WORD = Object.freeze({
    unknown: 'Validity unknown',
    reported_working: 'Reported working',
    reported_failed: 'Reported not working',
});

const FEED_SQL = `SELECT c.id, c.code, c.title, c.description, c.status, c.expires_at,
                         c.created_at, c.updated_at,
                         m.name AS merchant_name, m.status AS merchant_status
                  FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id
                  WHERE ${ACTIVE_SQL}
                  ORDER BY c.created_at DESC, c.updated_at DESC, c.id DESC
                  LIMIT @limit`;
const RESTRICTIONS_SQL = `SELECT coupon_id, kind, value, amount_minor, currency
                          FROM coupon_restrictions WHERE coupon_id = ANY(@ids) ORDER BY id`;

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

/** Rows from FEED_SQL → feed.item@1 objects; malformed rows are skipped, never thrown. */
function feedItems(rows, { coupons = null, publication = null, restrictionsByCoupon = new Map() } = {}) {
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
        const expiry = expiresMs == null ? null : new Date(expiresMs).toISOString().slice(0, 10);
        const status = STATUS_WORD[row.status];
        const tail = `${status}. ${expiry ? `Expires ${expiry}.` : 'Expiry unknown.'}`;
        const head = `${shop} coupon code ${code}.`;
        const restrictions = restrictionsByCoupon instanceof Map ? restrictionsByCoupon.get(row.id) || [] : [];
        const restrictionText = coupons && typeof coupons.restrictionsText === 'function' && restrictions.length
            ? coupons.restrictionsText(restrictions) : '';
        const descText = clean(row.description || '', 220);
        const room = Math.max(0, 490 - head.length - tail.length - 2);
        const terms = room > 0 ? clean([descText, clean(restrictionText, 180)].filter(Boolean).join(' '), room) : '';
        const title = clean(`${code} — ${offer} (${shop})`, 280);
        if (!title) continue;
        const text = clean([head, terms, tail].filter(Boolean).join(' '), 500);
        out.push({ id: row.id, type: 'coupon', kind: 'deal', title, text, url, at: new Date(atMs).toISOString() });
    }
    return out;
}

function createCouponsFeed({ store, coupons, publication }) {
    const { db } = store;
    const q = {
        newest: db.prepare(FEED_SQL),
        restrictions: db.prepare(RESTRICTIONS_SQL),
    };

    async function list({ limit = 50 } = {}) {
        const n = clampLimit(limit);
        const rows = await q.newest.all({ now: store.now(), limit: n });
        const ids = rows.map((r) => r && r.id).filter((id) => typeof id === 'string' && COUPON_ID_RE.test(id));
        const restrictionsByCoupon = new Map();
        if (ids.length) {
            for (const r of await q.restrictions.all({ ids })) {
                if (!restrictionsByCoupon.has(r.coupon_id)) restrictionsByCoupon.set(r.coupon_id, []);
                restrictionsByCoupon.get(r.coupon_id).push(r);
            }
        }
        return feedItems(rows, { coupons, publication, restrictionsByCoupon }).slice(0, n);
    }

    return { list };
}

module.exports = { createCouponsFeed, feedItems, clean, clampLimit, FEED_PATH, ORIGIN };
