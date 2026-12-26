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
 *     boosted move (openvibe-shared/boost runs the new body's inline scripts once) onto it counts it once too.
 *   - open() keeps the page's reading clock (5 s, 60 s, the final time) until pagehide and has no way to end it sooner
 *     (Shared 4.531), and a boosted swap fires no pagehide: the clock of a shop's page left by a boosted move to a code
 *     kept counting while the code was shown. So once a page's clock runs, boost is stopped (OVBoost.controller.stop()):
 *     the move off the page is a normal load, whose pagehide ends the clock with the time spent on that page. Back or
 *     Forward to another address then loads it (boost's pushed entries would otherwise leave this page shown); a step
 *     within the page (#part) stays. An ov-views.js that loads after the page was already left opens nothing, also
 *     when the tab came back to the same address meanwhile: each run of the script takes the next number in the
 *     window (__ovViewsOpenSeq) and only the latest run, the page instance now shown, may open.
 *   - stop() does not end a move already under way: boost.js checks it only when a move starts, and a pending fetch
 *     still swaps the next page in (Shared 4.531 boost.js go()). So a page a move has begun to leave (ov:boost:before
 *     after its script ran) never opens, also when ov-views.js arrives before the next page's HTML does. If its clock
 *     started before that event (the first move waits for route-transition.js before it says so), a swap that still
 *     lands (ov:boost:load with this page's script gone from the document) reloads the page shown, so pagehide ends the
 *     clock; a page swapped into a document whose clock already ran opens nothing itself (__ovViewsClock), its reload
 *     does. (The same lifecycle as OpenVibe.Reviews' entity page.)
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
 * The page's one open: OpenVibeViews.open(ref) as soon as ov-views.js is there, then boost is held (see above). The
 * script is loaded under the id the shared navbar's loader uses, so the navbar never loads a second copy (and this one
 * is not added when it already did). boost.js is deferred: on a page opened at load it is held at DOMContentLoaded.
 */
function viewOpen(ref) {
    if (!ref) return '';
    const [service, kind, id] = ref.split(':');
    const data = JSON.stringify({ service, kind, id }).replace(/</g, '\\u003c');
    const src = JSON.stringify(ovServe.url('ov-views.js')).replace(/</g, '\\u003c');
    return `<script>(function(){var r=${data},w=window,d=document,el=d.currentScript||null,at=here(),me=w.__ovViewsOpenSeq=(w.__ovViewsOpenSeq|0)+1,done=false,held=false,left=false;function here(){try{return w.location.pathname+w.location.search}catch(e){return""}}function gone(){return el?!el.isConnected:here()!==at}d.addEventListener("ov:boost:before",function(){left=true},{once:true});function hold(){if(held)return;var b=w.OVBoost&&w.OVBoost.controller;if(!b||typeof b.stop!=="function")return;b.stop();held=true;w.addEventListener("popstate",function(){if(here()!==at)w.location.reload()})}function go(){if(done)return true;var v=w.OpenVibeViews;if(!v||typeof v.open!=="function")return false;done=true;if(left||w.__ovViewsClock||w.__ovViewsOpenSeq!==me||here()!==at)return true;v.open(r);w.__ovViewsClock=true;d.addEventListener("ov:boost:load",function(){if(gone())w.location.reload()});hold();if(!held){d.addEventListener("DOMContentLoaded",hold,{once:true});w.addEventListener("load",hold,{once:true})}return true}if(go())return;var s=d.getElementById("ov-views-loader");if(!s){s=d.createElement("script");s.id="ov-views-loader";s.async=true;s.src=${src};d.head.appendChild(s)}s.addEventListener("load",go,{once:true})})();</script>`;
}

module.exports = { couponRef, merchantRef, viewCard, viewCount, viewOpen };
