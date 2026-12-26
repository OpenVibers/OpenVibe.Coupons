'use strict';

/**
 * Views on every code card and page and on the shop's page (openvibe-shared ov-views.js; the owner, 12-25: "add the
 * views feature to everything else ... so we can see how much engagement"). Counting, the eye and the number are all
 * openvibe-shared's; this file only says which item a card or a page stands for.
 *
 *   - One ref per item, the owner, type and id of its OpenVibe.Search document (domain/publication.js), so a card on
 *     another site counts the same item: `coupons:coupon:<id>` and `coupons:merchant:<id>`.
 *   - Only a publicly listed item has one: a code in active results (published, not expired or taken down, on an
 *     active shop: coupons.view()'s `active`, the rule publiclyListed() and the Search document use) and an active
 *     shop. A code waiting for review, one that ended or was taken down, and a pending or disabled shop are not
 *     counted and show no number, for everyone.
 *   - A card carries data-ov-view="<ref>" (its impression counts after a second on screen) and an empty
 *     <span data-ov-view-count> in its meta line, which fills itself with the eye and the number; a number that
 *     cannot be read leaves it empty (and unseen), never 0.
 *   - A page that is opened calls OpenVibeViews.open(ref) once, from an inline script in the page's own body, so a
 *     boosted move (openvibe-shared/boost runs the new body's inline scripts once) counts the new page once too.
 */
const ovServe = require('openvibe-shared/serve');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

/** A code's ref, only while it is in active results. v: coupons.view(). */
const couponRef = (v) => (v && v.active === true && ID_RE.test(String(v.id || '')) ? `coupons:coupon:${v.id}` : '');
/** A shop's ref, only while it is active. */
const merchantRef = (m) => (m && m.status === 'active' && ID_RE.test(String(m.id || '')) ? `coupons:merchant:${m.id}` : '');

/** The card's attribute (with its leading space), or nothing. */
const viewCard = (ref) => (ref ? ` data-ov-view="${esc(ref)}"` : '');
/** The place for the eye and the number in a meta line; `own` names the item where the place is not inside its card. */
const viewCount = (ref, { own = false } = {}) => (ref ? `<span class="cp-views" data-ov-view-count${own ? `="${esc(ref)}"` : ''}></span>` : '');

/**
 * The page's one open: OpenVibeViews.open(ref) as soon as ov-views.js is there. The script is loaded under the id the
 * shared navbar's loader uses, so the navbar never loads a second copy (and this one is not added when it already did).
 */
function viewOpen(ref) {
    if (!ref) return '';
    const [service, kind, id] = ref.split(':');
    const data = JSON.stringify({ service, kind, id }).replace(/</g, '\\u003c');
    const src = JSON.stringify(ovServe.url('ov-views.js')).replace(/</g, '\\u003c');
    return `<script>(function(){var r=${data},w=window,d=document;function go(){var v=w.OpenVibeViews;if(!v||typeof v.open!=="function")return false;v.open(r);return true}if(go())return;var s=d.getElementById("ov-views-loader");if(!s){s=d.createElement("script");s.id="ov-views-loader";s.async=true;s.src=${src};d.head.appendChild(s)}s.addEventListener("load",go,{once:true})})();</script>`;
}

module.exports = { couponRef, merchantRef, viewCard, viewCount, viewOpen };
