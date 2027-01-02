'use strict';
/**
 * The site's own list for the one OpenVibe feed (openvibe-shared/feed-source; plan feed coverage v2): Network's reader
 * polls GET /api/v1/feed/public on every open site, and until this list Coupons answered 404 there, so no code reached
 * the feed (Coupons #509 was the first draft of it).
 *
 * The list is the home page's own "New codes" (coupons.recentActive: published codes of active shops that are not
 * expired, disabled or past their known expiry, newest first), so the feed never shows more than the site does. Each
 * row is built from the code's public view (coupons.view), which never holds who submitted or reported it:
 *   id        the code's id, type coupon, kind deal
 *   title     "<code> — <title> (<shop>)", the title the site's RSS feed gives it
 *   text      the status people reported, the expiry ("Expiry unknown." when none is stated), the stated terms and
 *             the source's credit ("Code via DealNews.") that its terms ask for wherever the code is shown
 *   url       the code's own page (/c/<id>)
 *   picture   the site's share card, the picture the code's page shares (openvibe-shared/social)
 *   view_ref  coupons:coupon:<id>, the ref the code's cards already count views under (render/views.js)
 *   at        when the code was added
 * No actor: a code's submitter is never public. Paged as every site's list is: ?limit=1..100 (feed-source), newest
 * first. The query has no filter after it, so a list shorter than the limit is every active code: it says complete,
 * and Network removes a code that expired or was withdrawn once the list stops naming it.
 */
const social = require('openvibe-shared/social');
const pages = require('./render/pages');
const { couponRef } = require('./render/views');

function couponText(v) {
    const parts = [`${pages.STATUS_LABEL[v.status] || 'Validity unknown'}.`];
    parts.push(v.expiry.known ? `Expires ${v.expiry.expires_at.slice(0, 10)}.` : 'Expiry unknown.');
    for (const r of v.restrictions) {
        if (r.kind === 'min_spend') parts.push(`Minimum spend ${r.amount}.`);
        else if (r.kind === 'new_customers_only') parts.push('New customers only.');
        else if (r.kind === 'category') parts.push(`Category: ${r.value}.`);
        else if (r.kind === 'region') parts.push(`Region: ${r.value}.`);
        else if (r.value) parts.push(`${r.value}.`);
    }
    if (v.attribution) parts.push(`Code via ${v.attribution.text}.`);
    return parts.join(' ');
}

/** list({ limit }) for createFeedSource. origin: this site's public origin (config.baseUrl). */
function createFeedList({ coupons, merchants, origin }) {
    const base = String(origin || '').replace(/\/+$/, '');
    const picture = social.url('coupons', `${base}/shared`);
    return async ({ limit }) => {
        const rows = await coupons.recentActive(limit);
        const shops = new Map();
        const items = [];
        for (const c of rows) {
            if (!shops.has(c.merchant_id)) shops.set(c.merchant_id, await merchants.byId(c.merchant_id));
            const m = shops.get(c.merchant_id);
            const v = await coupons.view(c, { merchant: m });
            if (!v.active) continue;
            const ref = couponRef(v);
            items.push({
                id: v.id, type: 'coupon', kind: 'deal',
                title: `${v.code} — ${v.title} (${m.name})`,
                text: couponText(v),
                url: v.url,
                ...(picture ? { picture } : {}),
                ...(ref ? { view_ref: ref } : {}),
                at: v.created_at,
            });
        }
        return { items, complete: rows.length < limit };
    };
}

module.exports = { createFeedList, couponText };
