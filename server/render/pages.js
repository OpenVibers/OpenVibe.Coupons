'use strict';

/**
 * Page bodies (layout.js wraps them). Everything is in the HTML: codes as selectable text, status,
 * confidence, last report time, restrictions, expiry or "unknown", evidence, and plain forms.
 * Values are escaped by ssr.html unless wrapped in raw().
 *
 * Wording rules: an unknown is shown as unknown ("Expiry unknown", "No restrictions stated",
 * "No reports in the last 30 days"), never as a friendly default.
 */
const ssr = require('openvibe-publishing/ssr');
const kit = require('openvibe-shared/kit');
const { remindLink } = require('./remind');
const { titleConditions } = require('./title-conditions');
const { couponRef, viewCard, viewCount, viewOpen } = require('./views');

const { html: h, raw } = ssr;
const k = (markup) => raw(String(markup));   // a kit builder's markup (already escaped) inside an h`` template

const STATUS_LABEL = {
    unknown: 'Validity unknown',
    reported_working: 'Reported working',
    reported_failed: 'Reported not working',
    expired: 'Expired',
    disabled: 'Taken down',
};
// The one-line summary of the service: /llms.txt and /llms-full.txt open with it, and the home page
// hands it to the shell as its AI-readable summary (ai-summary meta and WebPage JSON-LD).
const SITE_SUMMARY = 'Coupon codes for online shops with merchant/domain matching, restrictions, honest expiry and validity reports by people; new codes from members and DealNews every hour.';
const BASIS_LABEL = {
    evidence: 'as stated on the evidence page',
    submitter: 'according to the person who submitted it',
    source: 'as the source states',
    staff: 'set by staff',
};
const REASON_LABEL = {
    invalid: 'Code not accepted', expired: 'Said it has expired', min_spend_not_met: 'Minimum spend not met',
    not_eligible: 'Not eligible (account, region or items)', other: 'Other',
};

const utc = (iso) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : null);
const regionName = (() => {
    let names = null;
    try { names = new Intl.DisplayNames(['en'], { type: 'region' }); } catch { /* no ICU */ }
    return (code) => { try { return names ? `${names.of(code)} (${code})` : code; } catch { return code; } };
})();

function hidden(csrf) { return h`<input type="hidden" name="csrf" value="${csrf}">`; }

/**
 * The status in this site's own words. A code nobody has ever reported on says "No reports yet" instead of
 * borrowing the verdict word "unknown"; a code with reports that are too few or disagree still says "Validity unknown".
 */
function statusLabel(v) {
    if (v && typeof v === 'object' && v.status === 'unknown' && v.reports && !v.reports.last_report_at
        && !(Number(v.reports.worked) || 0) && !(Number(v.reports.failed) || 0)) return 'No reports yet';
    const status = v && typeof v === 'object' ? v.status : v;
    return STATUS_LABEL[status] || status;
}

function statusBadge(v) {
    const status = v && typeof v === 'object' ? v.status : v;
    return h`<span class="status status-${status}">${statusLabel(v)}</span>`;
}

function expiryText(expiry) {
    if (!expiry.known) return h`<span class="unknown">Expiry unknown</span>`;
    const when = expiry.precision === 'date'
        ? h`${raw(ssr.timeTag(expiry.expires_at, { label: expiry.expires_at.slice(0, 10) }))} (end of that day in UTC; the merchant's time zone is not stated)`
        : h`${raw(ssr.timeTag(expiry.expires_at, { label: utc(expiry.expires_at) }))}`;
    return h`Expires ${when}, ${BASIS_LABEL[expiry.basis] || 'source not recorded'}`;
}

function confidenceText(v) {
    if (v.confidence == null) {
        // Never reported is not the same as "nothing lately": say which one it is.
        return v.reports.last_report_at
            ? h`<span class="unknown">No reports in the last ${v.reports.window_days} days</span>`
            : h`<span class="unknown">No reports yet</span>`;
    }
    return h`Confidence ${Math.round(v.confidence * 100)}% from ${v.reports.worked} “worked” and ${v.reports.failed} “didn't work” report${v.reports.worked + v.reports.failed === 1 ? '' : 's'} in the last ${v.reports.window_days} days (<a href="/about#confidence">how this is computed</a>)`;
}

function restrictionsList(list, title = '', description = '') {
    const fromTitle = titleConditions(title, list, description);
    if (!list.length && !fromTitle.length) return h`<p class="unknown">No restrictions stated. That does not mean there are none.</p>`;
    return h`<ul class="restrictions">${fromTitle.map((x) => h`<li>${x}</li>`)}${list.map((r) => {
        if (r.kind === 'min_spend') return h`<li>Minimum spend ${r.amount}</li>`;
        if (r.kind === 'category') return h`<li>Category: ${r.value}</li>`;
        if (r.kind === 'new_customers_only') return h`<li>New customers only</li>`;
        if (r.kind === 'region') return h`<li>Region: ${regionName(r.value)}</li>`;
        return h`<li>${r.value}</li>`;
    })}</ul>`;
}

function evidenceList(list) {
    const withUrl = list.filter((e) => e.url);
    if (!withUrl.length) return h`<p class="meta">Evidence: none recorded (submitted without a link).</p>`;
    return h`<p class="meta">Evidence: ${withUrl.map((e, i) => h`${i ? ', ' : ''}<a href="${e.url}" rel="nofollow ugc noopener">${hostOf(e.url)}</a>${e.merchant_page ? ' (the merchant\'s own site)' : ''}${e.retrieved_at ? h` (retrieved ${e.retrieved_at.slice(0, 10)})` : ''}`)}</p>`;
}
function hostOf(u) { try { return new URL(u).hostname; } catch { return u; } }

function reportForms(v, { viewer, csrf, back }) {
    if (!v.active) return '';
    if (!viewer || viewer.kind !== 'user') return h`<p class="meta"><a href="/auth/login?next=${encodeURIComponent(back)}">Sign in</a> to report whether it worked.</p>`;
    return h`<div class="report">
<form method="post" action="/c/${v.id}/report" class="inline">${hidden(csrf)}<input type="hidden" name="outcome" value="worked"><input type="hidden" name="back" value="${back}"><button type="submit">It worked</button></form>
<form method="post" action="/c/${v.id}/report" class="inline">${hidden(csrf)}<input type="hidden" name="outcome" value="failed"><input type="hidden" name="back" value="${back}">
<label>Why <select name="reason"><option value="">(not sure)</option>${Object.entries(REASON_LABEL).map(([k, l]) => h`<option value="${k}">${l}</option>`)}</select></label>
<button type="submit">It didn't work</button></form>
</div>`;
}

// ── A code, as people scan it (the owner, 2026-10-28, showing SimplyCodes' store page: "so much more organized") ──
// The discount first, then the code with Copy and the shop, one status line in this site's own words (an unknown is
// still called unknown), the stated restrictions as chips; everything else (each unknown in full, the evidence, how to
// apply it, a report with its reason) folds under Details, open on the code's own page.

/** DealNews' "Air Monitor for $35 + free shipping": a code for one product, not for the shop. */
const PRODUCT_DEAL_RE = /\bfor (?:(?:from|only|just|as low as) )?\$\s?\d[\d,]*(?:\.\d\d)?\b/i;
const isProductDeal = (v) => PRODUCT_DEAL_RE.test(v.title || '');

/** The headline a person scans for, from the code's own title (then its description): 40% off, $16 off, Free shipping, $24. */
/**
 * A description as readable paragraphs (12-16, UI note #1478: WINHOLIDAY26 showed the feed's "Suggested Promotional
 * Copy:" and one long run of sales copy): a feed's field label goes, and the text is split two sentences a paragraph.
 */
function descriptionParas(text) {
    const plain = String(text || '').replace(/^\s*(?:suggested\s+)?promotional\s+copy\s*:\s*/i, '').trim();
    if (!plain) return [];
    const sentences = plain.split(/(?<=[.!?])\s+(?=[A-Z0-9"'“(])/);
    const out = [];
    for (let i = 0; i < sentences.length; i += 2) out.push(sentences.slice(i, i + 2).join(' ').trim());
    return out.filter(Boolean);
}

function headline(v) {
    const title = v.title || '';
    const both = `${title} ${v.description || ''}`;
    // A rate the source qualifies keeps its qualifier (12-16, UI note #1345: Nike's "Up to 60% off + extra 25% off" was
    // headlined "60% off", Ashford's "Up to 84% off" as "84% off").
    const upTo = (mm) => (mm && mm[1] ? 'Up to ' : '');
    let m = /(up to\s*)?(\d{1,2}(?:\.\d)?)\s*%\s*off/i.exec(title) || /(up to\s*)?\((\d{1,2})%\)\s*off/i.exec(both) || /(up to\s*)?(\d{1,2})%\s*off/i.exec(both);
    if (m) return `${upTo(m)}${m[2]}% off`;
    m = /(up to\s*)?\$\s?(\d[\d,]*(?:\.\d\d)?)\s*off/i.exec(title);
    if (m) return `${upTo(m)}$${m[2]} off`;
    if (/free shipping/i.test(title) && !PRODUCT_DEAL_RE.test(title)) return 'Free shipping';
    m = PRODUCT_DEAL_RE.exec(title);
    if (m) {
        // A starting price keeps its "From" and the unit it is priced by (12-16, UI note #1479: Great Wolf's "for From $29
        // per person" was headlined "$29").
        const amount = m[0].replace(/^for\s*(?:(?:from|only|just|as low as)\s+)?/i, '').replace(/\s+/g, '');
        const from = /^for\s+(?:from|as low as)\b/i.test(m[0]) ? 'From ' : '';
        const unit = /^\s*(?:\/|per\s+)(person|night|guest|adult|child|room|month|year|day|week)\b/i.exec(title.slice(m.index + m[0].length));
        return `${from}${amount}${unit ? `/${unit[1].toLowerCase()}` : ''}`;
    }
    m = /(up to\s*)?\$\s?(\d[\d,]*(?:\.\d\d)?)\s*off/i.exec(both);
    if (m) return `${upTo(m)}$${m[2]} off`;
    return 'Code';
}

/**
 * The money the page's headline shows: an amount off ("$15 off") or a product's price ("Air monitor for
 * $35"). A percentage ("20% off"), free shipping or a plain code is not a price — a page that shows
 * none of those carries no Product/Offer at all.
 */
function moneyOf(v) {
    const head = headline(v);
    let m = /^\$(\d[\d,]*(?:\.\d\d)?)\s*off$/.exec(head);
    if (m) return { amount: Number(m[1].replace(/,/g, '')), symbol: '$', kind: 'off' };
    m = /^\$(\d[\d,]*(?:\.\d\d)?)$/.exec(head);
    if (m) return { amount: Number(m[1].replace(/,/g, '')), symbol: '$', kind: 'price' };
    return null;
}

/** The symbol a currency is written with ("$" for USD, "€" for EUR). */
function symbolOf(currency) {
    try {
        const parts = new Intl.NumberFormat('en', { style: 'currency', currency }).formatToParts(1);
        return (parts.find((p) => p.type === 'currency') || {}).value || null;
    } catch { return null; }
}

/**
 * The ISO 4217 code the code states for its money: the one its minimum spend records, and only when
 * that is the currency the page's money is written in (a "€20 off" code with a dollar minimum spend
 * is not dollars). A code that states no currency states no currency.
 */
function currencyOf(v, money) {
    if (!money) return null;
    const min = (v.restrictions || []).find((r) => r.kind === 'min_spend' && r.currency);
    if (!min) return null;
    return symbolOf(min.currency) === money.symbol ? min.currency : null;
}

/** The stated restrictions as short chips (none stated: no chips; Details says so in full). */
function restrictionChips(list) {
    if (!list.length) return '';
    return h`<ul class="cpn-chips">${list.map((r) => h`<li>${r.kind === 'min_spend' ? `Minimum spend ${r.amount}` : r.kind === 'category' ? `Category: ${r.value}` : r.kind === 'new_customers_only' ? 'New customers only' : r.kind === 'region' ? regionName(r.value) : r.value}</li>`)}</ul>`;
}

/** One status line: the status, what the reports say (or that there are none), when the last one came, the expiry and
 *  its views (`views`: the count place, render/views.js). */
function statusLine(v, views = '') {
    const parts = [];
    // No report ever: the badge already says "No reports yet", so it is not repeated here.
    if (v.confidence != null) parts.push(`Confidence ${Math.round(v.confidence * 100)}%`);
    else if (v.reports.last_report_at) parts.push(`No reports in the last ${v.reports.window_days} days`);
    if (v.reports.last_report_at) parts.push(`last report ${kit.when(v.reports.last_report_at).text}`);
    parts.push(v.expiry.known ? `Expires ${kit.when(v.expiry.expires_at).text}` : 'Expiry unknown');
    return h`<p class="cpn-status">${statusBadge(v)} <span>${parts.join(' · ')}${k(views)}</span></p>`;
}

/** Signed in: Worked / Didn't work in one tap (the reason is in Details); signed out, Details says how to report. */
function quickReport(v, { viewer, csrf, back }) {
    if (!v.active || !viewer || viewer.kind !== 'user') return '';
    const one = (outcome, label) => h`<form method="post" action="/c/${v.id}/report" class="inline">${hidden(csrf)}<input type="hidden" name="outcome" value="${outcome}"><input type="hidden" name="back" value="${back}"><button type="submit" class="cpn-vote">${label}</button></form>`;
    return h`<div class="cpn-report"><span>Did it work?</span>${one('worked', 'It worked')}${one('failed', "It didn't")}</div>`;
}

/** One code. v: coupons.view(); opts: { viewer, csrf, back, link, page, shopUrl, now, shop } (page: its own page, where the title is the h1) */
function couponCard(v, opts = {}) {
    const title = opts.link ? h`<a href="/c/${v.id}">${v.title}</a>` : v.title;
    // The currency the code states for its money, shown beside the amount on the code's own page: the page
    // says which currency it is in, and the page's structured data claims nothing more than that.
    const currency = opts.page ? currencyOf(v, moneyOf(v)) : null;
    // "Remind me" for the moment the code ends (plan L48 R3): on the code's own page it sits with the other actions,
    // on a card it is a quiet link in the card's own line. Only when the end is known and still ahead.
    const remind = remindLink(v, { now: opts.now, shop: opts.shop });
    // Its views (render/views.js): a card carries its ref and the count place; on its own page the place names the code.
    const ref = couponRef(v);
    return h`<article class="coupon cpn cpn--${v.status}" id="${v.id}"${k(opts.page ? '' : viewCard(ref))}>
<div class="cpn-top"><strong class="cpn-off">${headline(v)}</strong>${isProductDeal(v) ? h`<span class="cpn-scope">One product</span>` : ''}${currency ? h`<span class="cpn-scope">${currency}</span>` : ''}</div>
${opts.page ? h`<h1 class="coupon-title">${title}</h1>` : h`<h3 class="cpn-title">${title}</h3>`}
<div class="cpn-code"><code class="code" id="code-${v.id}">${v.code}</code>${k(kit.iconButton({ type: 'button', icon: 'copy', label: `Copy ${v.code}`, attrs: { 'data-ovk-copy': `#code-${v.id}`, hidden: true } }))}${opts.shopUrl ? k(kit.button({ href: opts.shopUrl, label: 'Shop', icon: 'open', kind: 'quiet', small: true, attrs: { rel: 'nofollow noopener', target: '_blank' } })) : ''}${opts.page && remind ? k(remind) : ''}</div>
${statusLine(v, viewCount(ref, { own: Boolean(opts.page) }))}
${!opts.page && remind ? h`<p class="meta">${k(remind)}</p>` : ''}
${restrictionChips(v.restrictions)}
${quickReport(v, opts)}
<details class="cpn-more"${opts.page ? ' open' : ''}><summary>Details</summary>
${descriptionParas(v.description).map((para) => h`<p>${para}</p>`)}
<p class="meta">${confidenceText(v)}</p>
${v.reports.last_report_at ? h`<p class="meta">Last report ${v.reports.last_report_at.slice(0, 10)} around ${v.reports.last_report_at.slice(11, 13)}:00 UTC</p>` : ''}
<p class="meta">${expiryText(v.expiry)}</p>
${restrictionsList(v.restrictions, v.title, v.description)}
${v.hints.length ? h`<ul class="hints">${v.hints.map((x) => h`<li>How to apply: ${x.text}</li>`)}</ul>` : ''}
${evidenceList(v.evidence)}
${v.attribution ? h`<p class="meta">Code via <a href="${v.attribution.url}" rel="nofollow noopener">${v.attribution.text}</a></p>` : ''}
${v.origin === 'ai' ? h`<p class="disclosure">Extracted by an AI workflow from the evidence page and reviewed by staff before listing. Its validity comes only from people's reports.</p>` : ''}
${reportForms(v, opts)}
</details>
</article>`;
}

function flash(msg) {
    if (!msg) return '';
    return h`<p class="notice" role="status">${msg}</p>`;
}

function errors(list) {
    if (!list || !list.length) return '';
    return h`<div class="errors" role="alert"><p>Please fix:</p><ul>${list.map((e) => h`<li>${e}</li>`)}</ul></div>`;
}

// Under the showcase (the front page) its hero is the page's one h1 and says what the site is, so the page starts at the
// search form; a search result page keeps the site's own h1 and lede.
function home({ merchants, recent, q, results, total, showcase = false }) {
    return h`${showcase ? '' : h`<h1>Coupon codes, honestly labelled</h1>
<p class="lede">Codes for online shops with their restrictions, their expiry (or “unknown”) and what people reported when they tried them. A code is only ever called working because people said it worked recently.</p>
`}<section class="find sc-sec${showcase ? ' after-showcase' : ''}" aria-labelledby="find-h"><h2 id="find-h">Find a shop</h2>
<form method="get" action="/" class="search" role="search"><label class="sr-only" for="q">Shop name or domain</label><input id="q" name="q" type="search" value="${q || ''}" maxlength="60" placeholder="Shop name or domain, like amazon.com"> <button type="submit" class="primary">Search</button></form></section>
${q ? h`<h2>Shops matching “${q}”</h2>${results.length ? h`<ul class="chips">${results.map((m) => h`<li><a class="chip" href="/m/${m.slug}">${m.name}</a></li>`)}</ul>` : h`<p class="empty">No shop matches. <a href="/submit">Submit a code</a> for a new one.</p>`}` : ''}
<section class="sc-sec" aria-labelledby="recent-h"><h2 id="recent-h">Recently added codes</h2>
${recent.length ? h`<ul class="offers">${recent.map((r) => { const ref = couponRef({ id: r.coupon.id, active: r.listed === true }); return h`<li${k(viewCard(ref))}><a class="offer-title" href="/c/${r.coupon.id}">${r.coupon.title}</a><span class="offer-meta"><a href="/m/${r.merchant.slug}">${r.merchant.name}</a> ${statusBadge(r.coupon)}${k(viewCount(ref))}</span></li>`; })}</ul>` : h`<p class="empty">No codes yet.</p>`}</section>
${shopsSection(merchants, total)}
<p class="meta"><a href="/about">How statuses and confidence work</a> · <a href="/feed.xml">RSS</a> · <a href="/atom.xml">Atom</a> · <a href="/feed.json">JSON Feed</a></p>`;
}

// The shops: the ones with an active code first (most codes first) as chips with their count; the rest fold away under
// one line, so thirty shops with nothing today do not bury the few that have something.
function shopsSection(merchants, total) {
    if (!merchants.length) return h`<section class="sc-sec" aria-labelledby="shops-h"><h2 id="shops-h">Shops</h2><p class="empty">No shops listed yet.</p></section>`;
    const byName = (a, b) => a.merchant.name.localeCompare(b.merchant.name, 'en', { sensitivity: 'base' });
    const live = merchants.filter((m) => m.active > 0).sort((a, b) => (b.active - a.active) || byName(a, b));
    const quiet = merchants.filter((m) => !(m.active > 0)).sort(byName);
    const chip = (m) => h`<li><a class="chip" href="/m/${m.merchant.slug}">${m.merchant.name}${m.active > 0 ? h` <span class="chip-n">${String(m.active)}<span class="sr-only"> active code${m.active === 1 ? '' : 's'}</span></span>` : ''}</a></li>`;
    return h`<section class="sc-sec" aria-labelledby="shops-h"><h2 id="shops-h">Shops</h2>
<p class="meta">${String(total)} shop${total === 1 ? '' : 's'} listed${live.length ? h`; ${String(live.length)} with an active code right now` : ''}.</p>
${live.length ? h`<ul class="chips">${live.map(chip)}</ul>` : ''}
${quiet.length ? h`<details class="quiet"><summary>${live.length ? 'Shops with no active code right now' : 'All shops'} (${String(quiet.length)})</summary><ul class="chips">${quiet.map(chip)}</ul></details>` : ''}</section>`;
}

const SHOP_TABS = ['codes', 'deals', 'about'];
/** The shop's tabs: Codes (for the shop or a category), Product deals (a code for one product), About; the first that has something opens. */
function shopTab(query, active) {
    const codes = active.filter((v) => !isProductDeal(v)).length;
    const asked = query && SHOP_TABS.includes(String(query.tab)) ? String(query.tab) : null;
    return asked || (codes || !active.length ? 'codes' : 'deals');
}

/** A week's Monday, for the buckets the API leaves null when fewer than 3 people reported. */
const DAY = 86400000;
const weekAt = (trend, i) => new Date(Date.parse(`${trend.from}T00:00:00Z`) + i * 7 * DAY).toISOString().slice(0, 10);
const weekDates = (trend) => trend.weeks.map((w, i) => (w ? w.week : weekAt(trend, i)));

/** The people a code's last 30 days of reports came from: "Worked for 4 of 7 people". */
function peopleLine(v) {
    const worked = Number(v.reports.worked) || 0, failed = Number(v.reports.failed) || 0, total = worked + failed;
    return total ? `Worked for ${worked} of ${total} people in the last ${v.reports.window_days} days.` : `No one reported in the last ${v.reports.window_days} days.`;
}

/**
 * A code's success over time: twelve weekly buckets of people whose most recent report that week said it worked or
 * didn't, drawn by the shared kit. A null bucket is fewer than 3 people and stays a gap; nothing names a person.
 */
function reportTrend(trend) {
    if (!trend || !Array.isArray(trend.weeks) || !trend.weeks.length) return '';
    const dates = weekDates(trend);
    const shown = trend.weeks.filter(Boolean);
    const worked = shown.reduce((n, w) => n + w.worked, 0), failed = shown.reduce((n, w) => n + w.failed, 0);
    if (!shown.length) return h`<section class="cpn-trend" aria-labelledby="trend-h"><h2 id="trend-h">Success over time</h2>
<p class="meta">Too few reports in the last ${trend.weeks.length} weeks to show a chart: a week needs at least ${trend.min_people} people.</p></section>`;
    const points = (field) => trend.weeks.map((w, i) => [dates[i], w ? w[field] : null]);
    const chart = kit.chart({
        type: 'line', title: `Worked and didn't work, last ${trend.weeks.length} weeks`, height: 180,
        label: 'Worked and did not work by week',
        note: `Each week counts people, not reports; a week with fewer than ${trend.min_people} people is left blank.`,
        x: { time: true, label: 'Week' }, y: { fmt: 'int', label: 'People' },
        series: [{ name: 'Worked', points: points('worked') }, { name: "Didn't work", points: points('failed') }],
    });
    return h`<section class="cpn-trend" aria-labelledby="trend-h"><h2 id="trend-h">Success over time</h2>
<p class="meta">${worked} people said it worked and ${failed} said it didn't, in the weeks with enough reports of the last ${trend.weeks.length}.</p>
<div class="cpn-chart">${k(chart)}</div>
<p class="meta">A week with fewer than ${trend.min_people} people is too few to show, so it stays blank.</p></section>`;
}

/** A shop's success rate per week across all its codes (weekly buckets, aggregate only). */
function merchantTrend(trend, name) {
    if (!trend || !Array.isArray(trend.weeks) || !trend.weeks.length) return '';
    const dates = weekDates(trend);
    const shown = trend.weeks.filter(Boolean);
    const worked = shown.reduce((n, w) => n + w.worked, 0), failed = shown.reduce((n, w) => n + w.failed, 0);
    const section = (body) => h`<section class="cpn-trend" aria-labelledby="shop-trend-h"><h2 id="shop-trend-h">Success over time</h2>${body}</section>`;
    if (!shown.length) return section(h`<p class="meta">Too few reports at ${name} in the last ${trend.weeks.length} weeks to show a success rate: a week needs at least ${trend.min_people} people.</p>`);
    const rate = Math.round((worked / (worked + failed)) * 100);
    const points = trend.weeks.map((w, i) => [dates[i], w ? Math.round((w.worked / (w.worked + w.failed)) * 100) : null]);
    const chart = kit.chart({
        type: 'line', title: `${name}: success rate by week, last ${trend.weeks.length} weeks`, height: 180,
        label: `${name} success rate by week`,
        note: `The share of people whose most recent report that week said it worked; a week with fewer than ${trend.min_people} people is left blank.`,
        x: { time: true, label: 'Week' }, y: { fmt: 'percent', label: 'Worked' },
        series: [{ name: '% worked', points }],
    });
    return section(h`<p class="meta">${rate}% of people said a code worked in the weeks with enough reports (${worked} of ${worked + failed}).</p>
<div class="cpn-chart">${k(chart)}</div>
<p class="meta">A week with fewer than ${trend.min_people} people is too few to show, so it stays blank.</p>`);
}

function couponPage({ v, m, history, weeks, viewer, csrf, back, flashMsg, now = Date.now() }) {
    return h`${raw(ssr.breadcrumbsHtml([{ name: 'Coupons', url: '/' }, { name: m.name, url: `/m/${m.slug}` }, { name: v.code }]))}
${flash(flashMsg)}
${v.active ? '' : h`<p class="notice">This code is not in active results (${STATUS_LABEL[v.status] ? STATUS_LABEL[v.status].toLowerCase() : v.status}${v.expiry.known && !v.active && v.status !== 'expired' ? ', past its expiry' : ''}).</p>`}
${couponCard(v, { viewer, csrf, back, page: true, now, shop: m.name })}
<p class="cpn-people">${peopleLine(v)}</p>
${reportTrend(weeks)}
<h2>Status history</h2>
${history.length ? h`<ol class="history">${history.map((x) => h`<li>${utc(new Date(x.created_at).toISOString())}: ${x.from_status ? h`${STATUS_LABEL[x.from_status] || x.from_status} to ` : ''}${STATUS_LABEL[x.to_status] || x.to_status}${x.confidence_after != null ? h`, confidence ${Math.round(x.confidence_after * 100)}%` : ''} <span class="meta">(${x.reason.startsWith('staff') ? 'staff' : x.reason.startsWith('service:') ? 'service' : x.reason})</span></li>`)}</ol>` : h`<p class="empty">No changes yet.</p>`}
<p class="meta"><a href="/c/${v.id}.json">This code as JSON</a></p>
${k(viewOpen(couponRef(v)))}`;
}

function about({ confidence }) {
    return h`<h1>How OpenVibe.Coupons labels codes</h1>
<h2 id="statuses">Statuses</h2>
<ul>
<li><strong>Validity unknown</strong>: nobody reported on it recently, or the reports disagree. New codes always start here, whoever submitted them.</li>
<li><strong>Reported working</strong> / <strong>Reported not working</strong>: what recent reports by people say. Nothing else can set these: not the submitter, not staff, not a source, not an AI model.</li>
<li><strong>Expired</strong>: its known expiry has passed (or staff recorded that it ended). It leaves active results at that moment.</li>
<li><strong>Taken down</strong>: removed by staff.</li>
</ul>
<h2 id="confidence">Confidence</h2>
<p>Only each person's most recent report on a code counts, one per day at most. A report weighs 0.5<sup>age / ${confidence.HALF_LIFE_DAYS} days</sup> and stops counting after ${confidence.WINDOW_DAYS} days. With W the weight of “worked” reports and F of “didn't work” reports:</p>
<p class="formula">confidence = (1 + e + W) / (2 + e + W + F)</p>
<p>where e is ${confidence.EVIDENCE_PRIOR} when the code was published on the merchant's own site, otherwise 0. With no report in the last ${confidence.WINDOW_DAYS} days there is no confidence at all (shown as “no reports”), because evidence alone says nothing about whether a code works today. A code is shown as reported working at ${Math.round(confidence.WORKING_AT * 100)}% or more and reported not working at ${Math.round(confidence.FAILED_AT * 100)}% or less, and only once the reports weigh at least ${confidence.MIN_MASS} (about one report younger than a week).</p>
<h2 id="expiry">Expiry</h2>
<p>An expiry is shown only when someone stated it, with who stated it. A date without a time means the end of that day in UTC, because the merchant's time zone is not known. When nobody stated an expiry it is “unknown”.</p>
<h2 id="privacy">Privacy</h2>
<p>Codes and their aggregates are public. Who submitted or reported a code is never shown, never returned by the API and never sent in events. Reports are stored under a keyed hash of the person, not their account id.</p>
<h2 id="helper">The OpenVibe Companion</h2>
<p>The <a href="/companion">OpenVibe Companion</a> browser extension sends this site only the <strong>hostname</strong> of the tab you are on, and only when you open it, to list that shop's codes. When you press “Try these codes on this page” it reads the page in your own browser (the coupon box, its Apply button and the order total) and nothing from the page leaves your browser. It never rewrites links or adds referral tags, and it never sends this site your OpenVibe sign-in: to report from it you <a href="/connect-extension">connect it</a> with a token that can only look up and report, and that you can revoke at any time.</p>`;
}

function submitForm({ values = {}, errs = [], csrf, viewer, merchantName = null }) {
    if (!viewer || viewer.kind !== 'user') {
        return h`<h1>Submit a code</h1><p>Submitted codes start as “validity unknown” until people report on them.</p><p><a class="ovk-btn ovk-btn--primary" href="/auth/login?next=%2Fsubmit">Sign in to submit a code</a></p>`;
    }
    const v = (k) => values[k] || '';
    return h`<h1>Submit a code</h1>
<p class="lede">It will be listed as “validity unknown” until people report whether it works. Codes for a shop we do not list yet wait until staff add the shop.</p>
${errors(errs)}
<form method="post" action="/submit" class="form cpn-submit">${hidden(csrf)}
<fieldset><legend>The shop</legend>
${merchantName ? h`<p>Shop: <strong>${merchantName}</strong></p><input type="hidden" name="merchant" value="${v('merchant')}">` : h`<label>Shop website (address or domain) <input name="url" required maxlength="2048" value="${v('url')}" placeholder="https://www.example-shop.com/"></label>`}
</fieldset>
<fieldset><legend>The code</legend>
<label>Code <input name="code" required maxlength="64" value="${v('code')}" autocomplete="off" spellcheck="false"></label>
<label>What it gives <input name="title" required maxlength="140" value="${v('title')}" placeholder="15% off shoes"></label>
<label>Details (optional) <textarea name="description" maxlength="1000" rows="3">${v('description')}</textarea></label>
<label>Where you found it (optional, a link) <input name="evidence_url" type="url" maxlength="2048" value="${v('evidence_url')}"></label>
</fieldset>
<fieldset><legend>Expiry</legend>
<label>Expires on (leave empty if unknown) <input name="expires" type="date" value="${v('expires')}"></label>
<label class="cpn-check"><input type="checkbox" name="expiry_basis" value="evidence"${values.expiry_basis === 'evidence' ? raw(' checked') : ''}> The linked page states this expiry</label>
</fieldset>
<fieldset><legend>Restrictions (only what is stated)</legend>
<div class="cpn-pair"><label>Minimum spend <input name="min_spend_amount" inputmode="decimal" maxlength="12" value="${v('min_spend_amount')}" placeholder="50.00"></label>
<label>Currency <input name="min_spend_currency" maxlength="3" value="${v('min_spend_currency')}" placeholder="USD"></label></div>
<label>Only for categories (comma-separated) <input name="categories" maxlength="400" value="${v('categories')}"></label>
<label class="cpn-check"><input type="checkbox" name="new_customers_only" value="1"${values.new_customers_only ? raw(' checked') : ''}> New customers only</label>
<label>Only in regions (ISO codes, comma-separated) <input name="regions" maxlength="200" value="${v('regions')}" placeholder="US, CA"></label>
<label>Other conditions <input name="restriction_other" maxlength="300" value="${v('restriction_other')}"></label>
<label>How to apply it (optional) <input name="hint" maxlength="300" value="${v('hint')}" placeholder="Enter it in the Promo code box at checkout"></label>
</fieldset>
<button type="submit" class="ovk-btn ovk-btn--primary">Submit the code</button>
</form>`;
}

function submitted({ coupon, merchant, duplicate }) {
    if (coupon.review_state === 'pending') {
        return h`<h1>Thanks — waiting for review</h1><p>${merchant.status === 'pending' ? `${merchant.name} is not listed yet. Staff will review the shop; your code will be listed with it.` : 'This code waits for staff review before it is listed.'}</p><p><a href="/">Back to all shops</a></p>`;
    }
    return h`<h1>${duplicate ? 'Already listed — your evidence was added' : 'Thanks — your code is listed'}</h1><p>It shows as “${STATUS_LABEL[coupon.status]}” until people report on it.</p><p><a href="/m/${merchant.slug}#${coupon.id}">See it on ${merchant.name}'s page</a></p>`;
}

function connect({ viewer, installs, csrf, created, errs = [] }) {
    const intro = h`<h1>Connect the OpenVibe Companion</h1>
<p class="lede">The <a href="/companion">OpenVibe Companion</a> shows and tries codes for the shop you are on. It works without connecting; connecting lets it report whether a code worked, as you, so the next person sees it.</p>
<ul>
<li>It sends this site only the <strong>hostname</strong> of the current tab, and only when you open it.</li>
<li>When you ask it to try codes, it reads the checkout page in your browser; nothing from the page is sent anywhere. It never sends full addresses and has no access to your OpenVibe account: the token below can only look up codes and (if you allow it) report on them.</li>
<li>Revoking a token here takes effect on its next request.</li>
</ul>`;
    if (!viewer || viewer.kind !== 'user') return h`${intro}<p><a class="ovk-btn ovk-btn--primary" href="/auth/login?next=%2Fconnect-extension">Sign in to create a token</a></p>`;
    return h`${intro}
${errors(errs)}
${created ? h`<div class="token-once" role="status"><p><strong>Your token for “${created.install.label}”</strong> — copy it into the helper's settings now. It is shown only once.</p><p><code class="token">${created.token}</code></p></div>` : ''}
<h2>Create a token</h2>
<form method="post" action="/connect-extension" class="form">${hidden(csrf)}
<label>Name this browser <input name="label" maxlength="60" placeholder="Firefox on my laptop"></label>
<label><input type="checkbox" name="scope_report" value="1" checked> Allow it to report whether codes worked</label>
<p class="meta">Looking up codes is always allowed. Nothing else is possible with this token.</p>
<button type="submit">Create token</button>
</form>
<h2>Your connected browsers</h2>
${installs.length ? h`<table class="installs"><thead><tr><th>Name</th><th>Token</th><th>Can</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${installs.map((i) => h`<tr>
<td>${i.label}</td><td><code>${i.token_hint}…</code></td><td>${i.scopes.map((s) => (s === 'coupons.report' ? 'look up, report' : '')).filter(Boolean)[0] || 'look up'}</td>
<td>${i.created_at.slice(0, 10)}</td><td>${i.last_used_at ? i.last_used_at.slice(0, 10) : 'never'}</td>
<td>${i.active ? h`<form method="post" action="/connect-extension/${i.id}/revoke">${hidden(csrf)}<button type="submit">Revoke</button></form>` : (i.revoked_at ? 'revoked' : 'expired')}</td></tr>`)}</tbody></table>` : h`<p class="empty">None yet.</p>`}`;
}

const COMPANION_RELEASE = 'https://github.com/OpenVibers/OpenVibe.Extensions/releases/latest';
const COMPANION_SOURCE = 'https://github.com/OpenVibers/OpenVibe.Extensions/tree/main/browser';
// The Companion release this notice describes, and every origin its code sends to, each with why: the host permissions
// (browser/manifest.json) and openvibe.run, where lib/network-api.js sends sign-in approvals (config RUN_ORIGIN).
// When a release changes what it asks for or where it sends, change these and the notice with it.
const COMPANION_VERSION = '0.9.2';
const COMPANION_ORIGINS = [
    ['openvibe.coupons', 'codes for the shop'],
    ['openvibe.network', 'your sign-in and the Dock'],
    ['openvibe.chat', 'the Dock\'s chats'],
    ['openvibe.codes', 'your own agent view'],
    ['openvibe.locker', 'your saved logins'],
    ['openvibe.email', 'email masks'],
    ['openvibe.run', 'approving a sign-in on another computer of yours'],
];

/**
 * /companion below its showcase (server/http/public.js draws the hero and the feature cards): what the OpenVibe
 * Companion (OpenVibers/OpenVibe.Extensions `browser/`) sees and sends, how to install it, connecting it.
 */
function companion() {
    return h`<h2 id="privacy">What it can see, and what it sends</h2>
<p>This is the Companion's privacy notice. It describes the Companion ${COMPANION_VERSION} as its code works, from <a href="${COMPANION_SOURCE}">its source</a>.</p>
<ul>
<li><strong>Permissions:</strong> the active tab, only after you click the Companion (<code>activeTab</code>); running its own packaged code in that tab (<code>scripting</code>): when you open the Companion on a tab it puts its “Use a mask” button into that tab's email fields, and its other code runs there only when you press that code's button; its own storage (<code>storage</code>); your OpenVibe sign-in (<code>identity</code>); a timer that locks Locker after 15 idle minutes (<code>alarms</code>); copying a password you asked for (<code>clipboardWrite</code>); and in Chrome only, a hidden page that clears that copy after 30 seconds (<code>offscreen</code>) and the side panel (<code>sidePanel</code>). It cannot see your other tabs, your history or your cookies, and it touches no tab you have not opened it on.</li>
<li><strong>It talks only to OpenVibe:</strong> ${COMPANION_ORIGINS.map(([host, why], i) => h`${i ? '; ' : ''}<code>${host}</code> (${why})`)}. The side panel shows your own agent stream from <code>openvibe.live</code>.</li>
<li><strong>Sent to OpenVibe.Coupons:</strong> the tab's hostname when you open it (for example <code>shop.example</code>), and a worked or did not work report when you have connected it and say so. Never the page's address, your cookies or your OpenVibe sign-in.</li>
<li><strong>Sent only if you sign in:</strong> your sign-in goes with the requests to <code>openvibe.network</code>, <code>openvibe.chat</code> and <code>openvibe.codes</code> (the side panel), <code>openvibe.locker</code> (Locker), <code>openvibe.email</code> (email masks) and <code>openvibe.run</code> (sign-in approvals). Locker logins are encrypted in your browser before they are saved, and a login is typed only into the exact site it was saved for, when you press Fill; when you approve a sign-in on another computer of yours, the login goes to it through <code>openvibe.run</code>, sealed to that computer's key. An email mask is made only when you press for one, and then the site's name (its hostname without <code>www.</code>) goes to <code>openvibe.email</code> as the new mask's label.</li>
<li><strong>Read from the page:</strong> the tab's address and title when you open it; the checkout page's coupon box, Apply button and total only when you press “Try these codes on this page”; a review site's rating only when you press “Save its rating to OpenVibe Reviews”; a rental's price, city and bedrooms only when you press “Keep on my Rent board” or “Check the rent”; in a tab you opened it on, the form around an email field you click into (its words, its button and how many password boxes it has), to tell a sign-up from a sign-in or a newsletter, which stays in your browser. A button that hands the page to OpenVibe.Rent, OpenVibe.Watch, OpenVibe.Food or OpenVibe.Reviews opens a tab you see, with the page's address (tracking removed) and title in it. Nothing else read from the page leaves your browser.</li>
<li><strong>Stored on this device:</strong> the optional connection token; if you sign in, a short sign-in token kept in memory and a refresh token and your account's id, username and name kept on this device, never synced; the sites you turned masks off for; unlocked Locker keys only in memory, gone when you lock, after 15 idle minutes or when the browser closes. Sign out ends the sign-in at OpenVibe.Network.</li>
</ul>
<h2 id="install">Install it</h2>
<p>It is not in the browser stores yet, so it installs from its release file:</p>
<ol>
<li>Download the zip from the <a href="${COMPANION_RELEASE}">latest release</a> and unzip it.</li>
<li><strong>Chrome, Edge or Brave:</strong> open <code>chrome://extensions</code>, turn on Developer mode, choose “Load unpacked” and pick the unzipped folder.</li>
<li><strong>Firefox:</strong> open <code>about:debugging</code>, choose “This Firefox”, then “Load Temporary Add-on”, and pick the <code>manifest.json</code> in the folder.</li>
<li>Pin it to the toolbar, open a shop's site and click it.</li>
</ol>
<h2>Connect it (optional)</h2>
<p>Without connecting, it looks up and tries codes. <a href="/connect-extension">Connect it</a> to report whether a code worked, so the labels stay honest for everyone. The token can only look up and report, and you can revoke it at any time.</p>
<p class="meta">Source code and the full privacy table: <a href="${COMPANION_SOURCE}">OpenVibers/OpenVibe.Extensions</a>. How codes are labelled: <a href="/about">the method</a>.</p>`;
}

const AUDIENCE_WORD = { public: 'Everyone', link: 'Anyone with the link', people: 'Specific people', private: 'Only me' };

/** audience null: the share row could not be read, so the page says it cannot tell rather than "Only me". */
function watching({ merchants, mine = true, audience = 'private', shareId = null, csrf = null }) {
    const who = AUDIENCE_WORD[audience] || null;
    const defaultOptions = ['private', 'people', 'link']
        .map((a) => h`<option value="${a}"${a === audience ? raw(' selected') : ''}>${AUDIENCE_WORD[a]}</option>`);
    // Who can open it, in the badge's own words: "Private to you." only while the list is Only me.
    const opens = !who ? 'Who can open this list could not be checked just now.'
        : audience === 'private' ? 'Private to you.' : `${who} can open this list.`;
    return h`<h1>${mine ? 'Shops you watch' : 'Watched shops'}</h1>
<p class="meta">${who ? h`<span class="badge">${who}</span> · ` : ''}${mine
        ? `${opens} When a new code for one of these shops is listed, you get a notification in your OpenVibe inbox (unless you muted service notifications there).`
        : 'you are reading a shared list · When a new code for one of these shops is listed, the list\'s owner gets a notification in their OpenVibe inbox (unless they muted service notifications there).'}</p>
${mine && shareId ? h`<section class="card" aria-labelledby="cp-watch-aud"><h2 id="cp-watch-aud">Who can open your list</h2>
<form method="post" action="/watching/defaults" class="inline-form">${csrf ? hidden(csrf) : ''}
<label>New list audience <select name="audience">${defaultOptions}</select></label><button type="submit">Save</button></form>
<p class="meta">The Share button changes this list. It is never listed anywhere.</p>
<p><button type="button" class="btn" data-ov-share-sheet data-kind="watchlist" data-id="${shareId}" data-title="Watched shops">Share</button></p></section>` : ''}
${merchants.length ? h`<ul class="merchant-list">${merchants.map((m) => h`<li><a href="/m/${m.slug}">${m.name}</a></li>`)}</ul>` : h`<p class="empty">${mine ? 'You are not watching any shop. Use “Watch this shop” on a shop\'s page.' : 'This list has no watched shops right now.'}</p>`}`;
}

/**
 * The page a person not on a Specific-people list's list sees: the audience, never a shop's name.
 * openvibe-shared draws the card from this markup (no inline script).
 */
function watchingGate({ id, signedInAs = '', signInUrl = '/auth/login' }) {
    return h`<h1>A watch list shared with specific people</h1>
<p>Sign in with the OpenVibe account it was shared with, or ask its owner for access.</p>
<div data-ov-share-gate data-kind="watchlist" data-id="${id}" data-signed-in-as="${signedInAs}" data-sign-in-url="${signInUrl}">This is shared with specific people. Sign in with the OpenVibe account it was shared with, or ask its owner for access.</div>`;
}

function staff({ pendingMerchants, pendingCoupons, holds, csrf, flashMsg, errs = [] }) {
    return h`<h1>Staff</h1>
${flash(flashMsg)}${errors(errs)}
<h2>Add a shop</h2>
<form method="post" action="/staff/merchants" class="form">${hidden(csrf)}
<label>Name <input name="name" required maxlength="120"></label>
<label>Domain <input name="host" required maxlength="253" placeholder="example-shop.com"></label>
<label><input type="checkbox" name="include_subdomains" value="1" checked> Include subdomains</label>
<label>Only under this path (optional) <input name="path_prefix" maxlength="200" placeholder="/shop/name"></label>
<button type="submit">Add</button></form>
<h2>Shops waiting for review (${pendingMerchants.length})</h2>
${pendingMerchants.length ? h`<ul>${pendingMerchants.map((m) => h`<li>${m.name} (${m.domains.join(', ')}) · ${m.codes} code(s)
<form method="post" action="/staff/merchants/${m.id}/status" class="inline">${hidden(csrf)}<input type="hidden" name="status" value="active"><button>Approve</button></form>
<form method="post" action="/staff/merchants/${m.id}/status" class="inline">${hidden(csrf)}<input type="hidden" name="status" value="disabled"><button>Reject</button></form></li>`)}</ul>` : h`<p class="empty">None.</p>`}
<h2>Codes waiting for review (${pendingCoupons.length})</h2>
${pendingCoupons.length ? h`<ul>${pendingCoupons.map((c) => h`<li><code>${c.code}</code> — ${c.title} at ${c.merchant} (${c.origin})${c.evidence ? h` · <a href="${c.evidence}" rel="nofollow noopener">evidence</a>` : ''}
<form method="post" action="/staff/coupons/${c.id}/approve" class="inline">${hidden(csrf)}<button>Publish</button></form>
<form method="post" action="/staff/coupons/${c.id}/status" class="inline">${hidden(csrf)}<input type="hidden" name="status" value="disabled"><button>Reject</button></form></li>`)}</ul>` : h`<p class="empty">None.</p>`}
<h2>Change a code</h2>
<form method="post" action="/staff/coupons/status" class="form">${hidden(csrf)}
<label>Code id <input name="id" required pattern="cpn_[0-9A-Z]{26}" placeholder="cpn_…"></label>
<label>Set <select name="status"><option value="disabled">Take down</option><option value="expired">Mark expired</option><option value="active">Back to active (recomputed from reports)</option></select></label>
<label>Note <input name="note" maxlength="200"></label>
<button type="submit">Apply</button></form>
<h2>Imported items held (${holds.length})</h2>
${holds.length ? h`<ul>${holds.map((x) => h`<li>${x.item_id} from ${x.source_key || '?'}: ${x.reason}${x.detail ? h` (${x.detail})` : ''} · ${x.attempts} attempt(s)</li>`)}</ul>` : h`<p class="empty">None.</p>`}`;
}

function message({ heading, text, action }) {
    return h`<h1>${heading}</h1><p>${text}</p>${action ? h`<p><a href="${action.href}">${action.label}</a></p>` : ''}`;
}

module.exports = {
    shopTab, isProductDeal, headline, moneyOf, symbolOf, currencyOf, home, shopsSection, merchantTrend, couponPage, couponCard, about, submitForm, submitted, connect, companion, COMPANION_RELEASE, watching, watchingGate, staff, message, STATUS_LABEL, statusLabel, SITE_SUMMARY,
    regionName, BASIS_LABEL, restrictionsList, descriptionParas };
