'use strict';

/** A reason in a public event is a short code; a staff note or a calling service's free text never leaves Coupons. */
function publicReason(reason) {
    const r = String(reason || '');
    if (r.startsWith('staff:')) return 'staff';
    return /^[a-z][a-z0-9_]{0,39}$/.test(r) ? r : 'other';
}

/**
 * Codes: submission, restrictions, hints, evidence, status and confidence, expiry.
 *
 * Status is exactly unknown | reported_working | reported_failed | expired | disabled, and only
 * three things move it:
 *   - people's reports (reports.js) through the confidence formula (confidence.js);
 *   - time: a known expiry passing (and old reports decaying back to unknown);
 *   - staff or a service holding coupons.status.update, and only to disabled / expired / back to
 *     active (which recomputes from reports). Nobody can SET reported_working or reported_failed.
 * A submission never carries a status or a confidence: those fields are refused, from people, from
 * services and from AI output alike.
 *
 * Unknown stays unknown: expires_at NULL is "expiry unknown" (never defaulted), confidence NULL is
 * "no recent reports", and "no restrictions stated" is not "no restrictions".
 *
 * Active results = published review state, merchant active, status not expired/disabled, and
 * (expires_at IS NULL OR expires_at > now). The time condition is in the query itself, so a code
 * leaves every active list at the instant it expires, before the sweep records the transition.
 */
const { ids } = require('openvibe-contracts');
const { ApiError } = require('../http/errors');
const confidence = require('./confidence');
const weekly = require('./weekly');
const { hosts } = require('openvibe-publishing/ingest');

const { attributionOf, hidesFromExtension, EXTENSION_HIDDEN_SQL, EXTENSION_SOURCE_KEYS } = require('./source-policy');

const ACTIVE_SQL = `c.review_state = 'published' AND c.status NOT IN ('expired','disabled')
                    AND (c.expires_at IS NULL OR c.expires_at > @now) AND m.status = 'active'`;

/** A shop's codes in the order its store page reads them; the id last, so the order is the same on every read. */
const ACTIVE_ORDER = `CASE c.status WHEN 'reported_working' THEN 0 WHEN 'unknown' THEN 1 ELSE 2 END, COALESCE(c.last_worked_at, 0) DESC, c.created_at DESC, c.id`;

const CODE_RE = /^[\x21-\x7E]{1,64}$/;
const REGION_RE = /^[A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF', 'PYG', 'RWF', 'KMF', 'GNF', 'DJF', 'BIF', 'VUV', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'KWD', 'OMR', 'JOD', 'TND', 'IQD', 'LYD']);
const FORBIDDEN_FIELDS = ['status', 'confidence', 'verified', 'working', 'valid', 'validity'];
const DAY = 24 * 60 * 60 * 1000;
const DECAY_BATCH = 2000;   // codes the decay sweep recomputes per run, walking all of them in id order

const exponent = (cur) => (ZERO_DECIMAL.has(cur) ? 0 : THREE_DECIMAL.has(cur) ? 3 : 2);
const text = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max));
const asList = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));

/** '50' | '49.99' | 50 in `currency` → minor units, or throws. */
function toMinor(amount, currency) {
    const s = String(amount).trim();
    const e = exponent(currency);
    const re = e === 0 ? /^\d{1,9}$/ : new RegExp(`^\\d{1,9}(\\.\\d{1,${e}})?$`);
    if (!re.test(s)) throw new ApiError(422, 'coupon.bad_min_spend', `min spend must be a plain amount with at most ${e} decimals`);
    const [whole, frac = ''] = s.split('.');
    return Number(whole) * 10 ** e + Number((frac + '000').slice(0, e) || 0);
}

function formatMinor(minor, currency) {
    const e = exponent(currency);
    const v = minor / 10 ** e;
    try { return new Intl.NumberFormat('en', { style: 'currency', currency, minimumFractionDigits: e, maximumFractionDigits: e }).format(v); } catch { return `${v.toFixed(e)} ${currency}`; }
}

/**
 * Expiry input → { expires_at, expires_precision } | null (unknown).
 * 'YYYY-MM-DD' → the end of that day in UTC (the merchant's time zone is not known; documented);
 * a date-time needs an explicit offset or Z (a zone-less time is ambiguous and refused).
 */
function parseExpiry(v, now) {
    if (v == null || v === '') return null;
    const s = String(v).trim();
    let at;
    let precision;
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
        at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
        const d = new Date(at);
        if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) at = NaN;
        precision = 'date';
    } else if ((m = s.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/))) {
        at = Date.parse(s);
        precision = 'instant';
    } else if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
        throw new ApiError(422, 'coupon.ambiguous_expiry', 'an expiry time needs a time zone (Z or ±hh:mm); or give just the date');
    } else {
        throw new ApiError(422, 'coupon.bad_expiry', 'expires must be YYYY-MM-DD or an ISO 8601 date-time with a time zone');
    }
    if (!Number.isFinite(at)) throw new ApiError(422, 'coupon.bad_expiry', 'expires is not a real date');
    if (at <= now) throw new ApiError(422, 'coupon.already_expired', 'that expiry has already passed');
    if (at > now + 5 * 365 * DAY) throw new ApiError(422, 'coupon.bad_expiry', 'expiry more than five years ahead');
    return { expires_at: at, expires_precision: precision };
}

/** Restrictions input (API object or form fields) → rows. Nothing stated → []. */
function parseRestrictions(r = {}) {
    const out = [];
    const min = r.min_spend;
    if (min && (min.amount !== undefined && min.amount !== '')) {
        const currency = String(min.currency || '').trim().toUpperCase();
        if (!CURRENCY_RE.test(currency)) throw new ApiError(422, 'coupon.bad_currency', 'min spend needs an ISO 4217 currency (e.g. USD)');
        out.push({ kind: 'min_spend', value: null, amount_minor: toMinor(min.amount, currency), currency });
    }
    const cats = asList(r.categories).map((c) => text(c, 60)).filter(Boolean);
    if (cats.length > 10) throw new ApiError(422, 'coupon.too_many_categories', 'at most 10 categories');
    for (const c of new Set(cats)) out.push({ kind: 'category', value: c });
    if (r.new_customers_only === true || r.new_customers_only === 'true' || r.new_customers_only === 'on' || r.new_customers_only === '1') {
        out.push({ kind: 'new_customers_only', value: null });
    }
    const regions = asList(r.regions).map((x) => String(x).trim().toUpperCase()).filter(Boolean);
    for (const x of regions) if (!REGION_RE.test(x)) throw new ApiError(422, 'coupon.bad_region', `region ${x} is not an ISO 3166-1 alpha-2 code`);
    if (regions.length > 50) throw new ApiError(422, 'coupon.too_many_regions', 'at most 50 regions');
    for (const x of new Set(regions)) out.push({ kind: 'region', value: x });
    const other = text(r.other, 300);
    if (other) out.push({ kind: 'other', value: other });
    return out;
}

/** Validate a submission body. → normalized input. */
function parseSubmission(body, now) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(422, 'request.invalid', 'body must be an object');
    for (const f of FORBIDDEN_FIELDS) {
        if (body[f] !== undefined) throw new ApiError(422, 'coupon.status_not_accepted', `"${f}" cannot be submitted: a code's status comes only from people's reports`);
    }
    const code = String(body.code == null ? '' : body.code).trim();
    if (!CODE_RE.test(code)) throw new ApiError(422, 'coupon.bad_code', 'code must be 1–64 printable characters without spaces');
    const title = text(body.title, 140);
    if (title.length < 3) throw new ApiError(422, 'coupon.title_required', 'title (what the code gives, e.g. "15% off shoes") is required');
    const expiry = parseExpiry(body.expires, now);
    let basis = null;
    if (expiry) basis = body.expiry_basis === 'evidence' ? 'evidence' : 'submitter';
    let evidence = null;
    if (body.evidence_url) {
        const u = String(body.evidence_url).trim();
        if (u.length > 2048 || !hosts.hostOfUrl(u)) throw new ApiError(422, 'coupon.bad_evidence', 'evidence_url must be an http(s) URL of a public site');
        evidence = new URL(u).toString();
    }
    if (basis === 'evidence' && !evidence) throw new ApiError(422, 'coupon.evidence_required', 'an expiry "stated on the evidence page" needs the evidence URL');
    const aiRun = body.ai_run_id == null ? null : text(body.ai_run_id, 64);
    return {
        code, code_key: code.toUpperCase(), title,
        description: text(body.description, 1000) || null,
        expiry, expiry_basis: basis, evidence_url: evidence,
        restrictions: parseRestrictions(body.restrictions || {}),
        hint: text(body.hint, 300) || null,
        ai_run_id: aiRun,
    };
}

function createCoupons({ store, merchants, publication, outbox = null }) {
    const { db } = store;
    const q = {
        byId: db.prepare('SELECT * FROM coupons WHERE id = ?'),
        byKey: db.prepare('SELECT * FROM coupons WHERE merchant_id = ? AND code_key = ?'),
        insert: db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, description, status, confidence, review_state, origin,
                                                 expires_at, expires_precision, expiry_basis, created_by, created_at, updated_at)
                            VALUES (@id, @merchant_id, @code, @code_key, @title, @description, 'unknown', NULL, @review_state, @origin,
                                    @expires_at, @expires_precision, @expiry_basis, @created_by, @now, @now)`),
        restrictionInsert: db.prepare('INSERT INTO coupon_restrictions (coupon_id, kind, value, amount_minor, currency, created_at) VALUES (@coupon_id, @kind, @value, @amount_minor, @currency, @now)'),
        restrictions: db.prepare('SELECT kind, value, amount_minor, currency FROM coupon_restrictions WHERE coupon_id = ? ORDER BY id'),
        hintInsert: db.prepare('INSERT INTO coupon_application_hints (merchant_id, coupon_id, text, created_by, created_at) VALUES (?, ?, ?, ?, ?)'),
        hints: db.prepare('SELECT id, coupon_id, text FROM coupon_application_hints WHERE merchant_id = ? AND (coupon_id IS NULL OR coupon_id = ?) ORDER BY coupon_id IS NOT NULL, id'),
        merchantHints: db.prepare('SELECT id, coupon_id, text FROM coupon_application_hints WHERE merchant_id = ? AND coupon_id IS NULL ORDER BY id'),
        sourceInsert: db.prepare(`INSERT INTO coupon_sources (coupon_id, kind, evidence_url, merchant_evidence, sources_item_id, sources_item_rev, source_key, retrieved_at, ai_run_id, submitted_by, created_at)
                                  VALUES (@coupon_id, @kind, @evidence_url, @merchant_evidence, @sources_item_id, @sources_item_rev, @source_key, @retrieved_at, @ai_run_id, @submitted_by, @now)`),
        sources: db.prepare('SELECT * FROM coupon_sources WHERE coupon_id = ? ORDER BY id'),
        sameEvidence: db.prepare('SELECT 1 FROM coupon_sources WHERE coupon_id = ? AND evidence_url = ? AND removed_at IS NULL'),
        merchantEvidence: db.prepare('SELECT 1 FROM coupon_sources WHERE coupon_id = ? AND merchant_evidence = 1 AND removed_at IS NULL LIMIT 1'),
        submittedSince: db.prepare('SELECT COUNT(*) AS n FROM coupon_sources WHERE submitted_by = ? AND created_at > ?'),
        reportsFor: db.prepare('SELECT reporter_key, outcome, updated_at FROM coupon_validation_reports WHERE coupon_id = ? AND updated_at > ?'),
        update: db.prepare(`UPDATE coupons SET status = @status, confidence = @confidence, status_reason = @status_reason, expired_at = @expired_at,
                            disabled_at = @disabled_at, updated_at = @now WHERE id = @id`),
        history: db.prepare(`INSERT INTO coupon_status_history (coupon_id, from_status, to_status, confidence_before, confidence_after, reason, actor, created_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
        historyFor: db.prepare('SELECT from_status, to_status, confidence_before, confidence_after, reason, created_at FROM coupon_status_history WHERE coupon_id = ? ORDER BY id DESC LIMIT 50'),
        active: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE c.merchant_id = @merchant AND ${ACTIVE_SQL}
                            ORDER BY ${ACTIVE_ORDER} LIMIT 200`),
        // Every active code of a shop as id and title only, in the same order: the store page counts and pages through
        // them all (a shop with more than the 200 above, Amazon for one, kept the rest out of reach).
        activeIndex: db.prepare(`SELECT c.id, c.title FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE c.merchant_id = @merchant AND ${ACTIVE_SQL}
                                 ORDER BY ${ACTIVE_ORDER} LIMIT 50000`),
        // The rows the store page shows, read by id under the same rules and the same instant as the index: a code
        // that left active results (expired, disabled, unpublished, its shop disabled) or another shop's id stays out.
        activeByIds: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE c.merchant_id = @merchant AND c.id = ANY(@ids) AND ${ACTIVE_SQL}
                                 ORDER BY ${ACTIVE_ORDER}`),
        activeCount: db.prepare(`SELECT COUNT(*) AS n FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE c.merchant_id = @merchant AND ${ACTIVE_SQL}`),
        activeCounts: db.prepare(`SELECT c.merchant_id, COUNT(*) AS n FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE c.merchant_id = ANY(@merchants) AND ${ACTIVE_SQL} GROUP BY c.merchant_id`),
        recentlyEnded: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id
                                   WHERE c.merchant_id = @merchant AND c.review_state = 'published' AND m.status = 'active'
                                     AND (c.status = 'expired' OR (c.expires_at IS NOT NULL AND c.expires_at <= @now)) AND c.status <> 'disabled'
                                   ORDER BY COALESCE(c.expired_at, c.expires_at) DESC LIMIT 10`),
        recentActive: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE ${ACTIVE_SQL}
                                  ORDER BY c.created_at DESC LIMIT @limit`),
        // The front page (http/public.js): what ends soon, what people said works, and the numbers.
        endingSoon: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE ${ACTIVE_SQL}
                                AND c.expires_at IS NOT NULL AND c.expires_at <= @until ORDER BY c.expires_at, c.id LIMIT @limit`),
        reportedWorking: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE ${ACTIVE_SQL}
                                     AND c.status = 'reported_working' ORDER BY c.last_worked_at DESC NULLS LAST, c.id LIMIT @limit`),
        homeStats: db.prepare(`SELECT COUNT(*) AS active,
                                      COUNT(DISTINCT c.merchant_id) AS shops,
                                      COUNT(*) FILTER (WHERE c.expires_at IS NOT NULL) AS dated,
                                      COUNT(*) FILTER (WHERE c.expires_at IS NOT NULL AND c.expires_at <= @until) AS ending,
                                      COUNT(*) FILTER (WHERE c.created_at > @since) AS added,
                                      COUNT(*) FILTER (WHERE c.status = 'reported_working') AS working
                                 FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE ${ACTIVE_SQL}`),
        reportsSince: db.prepare('SELECT COUNT(*) AS n FROM coupon_validation_reports WHERE updated_at > ?'),
        // A shop's reports since a moment: one per person and code, the same unit the code's own counts use
        // (each person's most recent report on a code counts once).
        merchantReports: db.prepare(`SELECT COUNT(*) AS n FROM (SELECT DISTINCT r.coupon_id, r.reporter_key FROM coupon_validation_reports r
                                       JOIN coupons c ON c.id = r.coupon_id WHERE c.merchant_id = @merchant AND r.updated_at > @since) x`),
        allActive: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE ${ACTIVE_SQL} ORDER BY c.created_at DESC LIMIT 50000`),
        activePage: db.prepare(`SELECT c.* FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE ${ACTIVE_SQL} ORDER BY c.id LIMIT @limit OFFSET @offset`),
        allPage: db.prepare('SELECT c.* FROM coupons c ORDER BY c.id LIMIT @limit OFFSET @offset'),
        // One page of a shop's active codes for /m/<slug>.json and /api/v1/merchants/<id>/coupons, in the store page's
        // order with the id last, so a page read after the one before it neither repeats nor skips a code (the plain
        // `active` list stops at 200), and the count of all of them. For a browser extension (@extension) the codes its
        // source keeps out of extensions are not numbered or counted, and left_out says how many they are. One
        // statement, so one snapshot: a code added or withdrawn while it runs is in the rows and the counts or in none.
        // A page past the end is one row with page_total, left_out and no code (id NULL).
        activeOfMerchantPage: db.prepare(`WITH f AS (SELECT c.*, CASE WHEN @extension::boolean THEN ${EXTENSION_HIDDEN_SQL} ELSE false END AS ext_hidden
                                                       FROM coupons c JOIN coupon_merchants m ON m.id = c.merchant_id WHERE c.merchant_id = @merchant AND ${ACTIVE_SQL}),
                                               a AS (SELECT c.*, ROW_NUMBER() OVER (ORDER BY ${ACTIVE_ORDER}) AS page_pos FROM f c WHERE NOT c.ext_hidden)
                                          SELECT n.page_total, n.left_out, a.* FROM (SELECT (SELECT COUNT(*) FROM a) AS page_total,
                                                                                            (SELECT COUNT(*) FROM f WHERE f.ext_hidden) AS left_out) n
                                          LEFT JOIN a ON a.page_pos > @offset AND a.page_pos <= @end
                                          ORDER BY a.page_pos`),
        dueExpiry: db.prepare(`SELECT id FROM coupons WHERE expires_at IS NOT NULL AND expires_at <= ? AND status NOT IN ('expired','disabled') LIMIT 500`),
        // The codes whose status or confidence can still move with time, in id order after @after: the sweep walks them
        // all, DECAY_BATCH a run, so a shop past the batch is reached too (one fixed set of 2000 kept coming back).
        decaying: db.prepare(`SELECT c.id FROM coupons c
                              WHERE c.id > @after AND c.status NOT IN ('expired','disabled')
                                AND (c.confidence IS NOT NULL OR c.status <> 'unknown'
                                     OR EXISTS (SELECT 1 FROM coupon_validation_reports r WHERE r.coupon_id = c.id AND r.updated_at > @since))
                              ORDER BY c.id LIMIT @limit`),
        pendingReview: db.prepare(`SELECT c.* FROM coupons c WHERE c.review_state = 'pending' AND c.status <> 'disabled' ORDER BY c.created_at LIMIT 200`),
        setReview: db.prepare("UPDATE coupons SET review_state = 'published', updated_at = ? WHERE id = ? AND review_state = 'pending'"),
        watchers: db.prepare('SELECT subject FROM coupon_watches WHERE merchant_id = ? ORDER BY created_at LIMIT 1000'),
        setExpiry: db.prepare('UPDATE coupons SET expires_at = ?, expires_precision = ?, expiry_basis = ?, updated_at = ? WHERE id = ?'),
        // Each reporter's latest report counts once (DISTINCT ON keeps the newest row per reporter).
        reportCounts: db.prepare(`SELECT outcome, COUNT(*) AS n FROM (
                                      SELECT DISTINCT ON (reporter_key) reporter_key, outcome FROM coupon_validation_reports
                                       WHERE coupon_id = ? AND updated_at > ? ORDER BY reporter_key, updated_at DESC) latest
                                  GROUP BY outcome`),
        // A code's reports by person and day, for the page's weekly buckets (weekly.js counts people, not rows).
        reportPeopleDays: db.prepare(`SELECT reporter_key, day, outcome, updated_at FROM coupon_validation_reports
                                      WHERE coupon_id = ? AND day >= ? ORDER BY reporter_key, day, updated_at`),
        // The same for a shop: every code it owns. A person who reports two of its codes counts once a week.
        merchantPeopleDays: db.prepare(`SELECT r.reporter_key, r.day, r.outcome, r.updated_at FROM coupon_validation_reports r
                                        JOIN coupons c ON c.id = r.coupon_id WHERE c.merchant_id = ? AND r.day >= ?
                                        ORDER BY r.reporter_key, r.day, r.updated_at`),
        byMerchantPending: db.prepare("SELECT id FROM coupons WHERE merchant_id = ? AND review_state = 'pending'"),
        ofMerchant: db.prepare('SELECT id FROM coupons WHERE merchant_id = ?'),
    };

    const get = async (id) => await q.byId.get(String(id || ''));
    let decayCursor = '';   // the last code the decay sweep recomputed ('' = start from the first)

    async function restrictionsOf(id) { return await q.restrictions.all(id); }

    function restrictionsText(rows) {
        return rows.map((r) => {
            if (r.kind === 'min_spend') return `Minimum spend ${formatMinor(r.amount_minor, r.currency)}`;
            if (r.kind === 'category') return `Category: ${r.value}`;
            if (r.kind === 'new_customers_only') return 'New customers only';
            if (r.kind === 'region') return `Region: ${r.value}`;
            return r.value;
        }).join('\n');
    }

    async function sourceRefs(id) {
        return (await q.sources.all(id)).filter((s) => s.sources_item_id && !s.removed_at)
            .map((s) => ({ service: 'sources', type: 'item', id: s.sources_item_id, ...(Number.isInteger(s.sources_item_rev) ? { revision: s.sources_item_rev } : {}), ...(s.evidence_url ? { url: s.evidence_url } : {}), ...(s.retrieved_at ? { retrievedAt: s.retrieved_at } : {}) }));
    }

    async function activeCount(merchantId) { return (await q.activeCount.get({ merchant: merchantId, now: store.now() })).n; }
    /** merchant id → active coupons, for many merchants in one query (missing = 0). */
    async function activeCounts(merchantIds) {
        const rows = merchantIds.length ? await q.activeCounts.all({ merchants: merchantIds, now: store.now() }) : [];
        return new Map(rows.map((r) => [r.merchant_id, r.n]));
    }

    /** Send the Search documents of a code and its merchant (inside a transaction). */
    async function syncIndex(c, { traceparent } = {}) {
        const m = await merchants.byId(c.merchant_id);
        await publication.sendDocument(publication.couponDocument(c, m, { restrictionsText: restrictionsText(await restrictionsOf(c.id)), sourceRefs: await sourceRefs(c.id) }), { traceparent, page: publication.couponPath(c) });
        if (m) await publication.sendDocument(publication.merchantDocument(m, await activeCount(m.id)), { traceparent, page: publication.merchantPath(m) });
    }

    async function syncMerchant(m, { traceparent } = {}) {
        await publication.sendDocument(publication.merchantDocument(m, await activeCount(m.id)), { traceparent, page: publication.merchantPath(m) });
        for (const { id } of await q.ofMerchant.all(m.id)) {
            const c = await get(id);
            await publication.sendDocument(publication.couponDocument(c, m, { restrictionsText: restrictionsText(await restrictionsOf(c.id)), sourceRefs: await sourceRefs(c.id) }), { traceparent, page: publication.couponPath(c) });
        }
    }

    async function publiclyListed(c) {
        const m = await merchants.byId(c.merchant_id);
        return Boolean(m && m.status === 'active' && confidence.isActive(c, store.now()));
    }

    /**
     * The people watching the code's merchant are told it is listed (coupons.watch.matched v1, one internal event per
     * watcher, inside the caller's transaction): only when it is publicly listed now, never the person who submitted
     * it, and never twice, since every caller runs once per listing (creation, or the one pending → published
     * approval). OpenVibe.Network turns each into an inbox notification linking the coupon page. No code text leaves.
     */
    /** The stated expiry as ISO text (the date alone when it is known only to the day), or null when unknown. */
    function expiryText(c) {
        if (c.expires_at == null) return null;
        const ms = typeof c.expires_at === 'number' || /^\d+$/.test(String(c.expires_at)) ? Number(c.expires_at) : Date.parse(c.expires_at);
        if (!Number.isFinite(ms)) return null;
        const iso = new Date(ms).toISOString();
        return c.expires_precision === 'day' ? iso.slice(0, 10) : iso;
    }

    async function notifyWatchers(c, { exclude = null, traceparent } = {}) {
        if (!await publiclyListed(c)) return 0;
        const m = await merchants.byId(c.merchant_id);
        let n = 0;
        for (const { subject } of await q.watchers.all(c.merchant_id)) {
            if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject) || subject === exclude) continue;
            await publication.emit('coupons.watch.matched', { type: 'coupon', id: c.id }, {
                recipient: subject, merchant_id: m.id, merchant_name: String(m.name).slice(0, 200), merchant_url: publication.merchantUrl(m),
                coupon_id: c.id, coupon_url: publication.couponUrl(c), title: String(c.title || 'A new code').slice(0, 500),
                expires_at: expiryText(c),
            }, { traceparent });
            n++;
        }
        return n;
    }

    function lifecyclePayload(c, extra = {}) {
        return { merchant_id: c.merchant_id, status: c.status, confidence: c.confidence, review_state: c.review_state,
            expires_at: c.expires_at != null ? new Date(c.expires_at).toISOString() : null, canonical_url: publication.couponUrl(c), ...extra };
    }

    /**
     * Recompute status and confidence from reports and time (inside a transaction), record the
     * change in coupon_status_history, emit events and Search documents.
     * forceStatus: 'disabled' | 'expired' | 'unknown' (re-enable) for staff/service changes.
     */
    async function recompute(id, opts = {}) { return (await recomputed(id, opts)).after; }

    /** recompute, with the row it started from: → { before, after } (both null for no such code). */
    async function recomputed(id, { reason, actor = 'system', forceStatus = null, traceparent } = {}) {
        const before = await get(id);
        if (!before) return { before: null, after: null };
        const now = store.now();
        let base = before;
        if (forceStatus === 'disabled') base = { ...before, status: 'disabled' };
        else if (forceStatus === 'expired') base = { ...before, status: 'expired', expired_at: now };
        else if (forceStatus === 'unknown') base = { ...before, status: 'unknown', expired_at: null, disabled_at: null };
        const reports = await q.reportsFor.all(id, now - confidence.WINDOW_DAYS * DAY);
        const ev = confidence.evaluate(base, reports, { merchantEvidence: Boolean(await q.merchantEvidence.get(id)), now });
        const statusChanged = ev.status !== before.status;
        const confChanged = ev.confidence !== before.confidence;
        if (!statusChanged && !confChanged && !forceStatus) return { before, after: before };
        let expiredAt = null;
        if (ev.status === 'expired') expiredAt = before.status === 'expired' && before.expired_at ? before.expired_at : (before.expires_at != null && before.expires_at <= now ? before.expires_at : now);
        await q.update.run({
            id, status: ev.status, confidence: ev.confidence, now,
            status_reason: statusChanged || forceStatus ? reason : before.status_reason,
            expired_at: expiredAt,
            disabled_at: ev.status === 'disabled' ? (before.disabled_at || now) : null,
        });
        const after = await get(id);
        if (statusChanged || confChanged) await q.history.run(id, before.status, after.status, before.confidence, after.confidence, reason, actor, now);
        if (statusChanged) {
            const type = after.status === 'expired' ? 'coupons.coupon.expired' : after.status === 'disabled' ? 'coupons.coupon.disabled' : 'coupons.coupon.updated';
            await publication.emit(type, { type: 'coupon', id }, lifecyclePayload(after, { previous_status: before.status, reason: publicReason(reason) }), { isPublic: await publiclyListed(after) || await publiclyListed(before), traceparent });
        }
        if (confChanged) {
            await publication.emit('coupons.confidence.changed', { type: 'coupon', id }, { merchant_id: after.merchant_id, from: before.confidence, to: after.confidence, status: after.status }, { traceparent });
        }
        await syncIndex(after, { traceparent });
        return { before, after };
    }

    async function addSource(couponId, merchant, { kind, evidence_url = null, sources_item_id = null, sources_item_rev = null, source_key = null, retrieved_at = null, ai_run_id = null, submitted_by = null }) {
        await q.sourceInsert.run({
            coupon_id: couponId, kind, evidence_url, merchant_evidence: evidence_url && await merchants.ownsUrl(merchant, evidence_url) ? 1 : 0,
            sources_item_id, sources_item_rev, source_key, retrieved_at, ai_run_id, submitted_by, now: store.now(),
        });
    }

    async function checkSubmissionRate(actorId, limits) {
        const now = store.now();
        if ((await q.submittedSince.get(actorId, now - 60 * 60 * 1000)).n >= limits.submissionsPerHour
            || (await q.submittedSince.get(actorId, now - DAY)).n >= limits.submissionsPerDay) {
            throw new ApiError(429, 'submission.rate_limited', 'too many submissions; try again later');
        }
    }

    /**
     * Create a code (or add evidence to the same code). Inside one transaction.
     * who: { actor: usr_…|svc:…, kind: 'member'|'staff'|'ai', subject }
     * target: { merchant } (resolved by the caller)
     * → { coupon, merchant, duplicate, created }
     */
    async function submit(who, merchant, input, { limits, traceparent } = {}) {
        await checkSubmissionRate(who.actor, limits);
        return await store.tx(async () => {
            const existing = await q.byKey.get(merchant.id, input.code_key);
            if (existing) {
                if (existing.status === 'disabled') throw new ApiError(409, 'coupon.disabled', 'this code was taken down and cannot be resubmitted');
                if (existing.status === 'expired' || (existing.expires_at != null && existing.expires_at <= store.now())) {
                    throw new ApiError(409, 'coupon.expired', 'this code is recorded as expired');
                }
                if (!input.evidence_url || !await q.sameEvidence.get(existing.id, input.evidence_url)) {
                    await addSource(existing.id, merchant, { kind: who.kind, evidence_url: input.evidence_url, ai_run_id: input.ai_run_id, submitted_by: who.actor });
                    await recompute(existing.id, { reason: 'evidence', actor: 'system', traceparent });
                }
                return { coupon: await get(existing.id), merchant, duplicate: true, created: false };
            }
            const now = store.now();
            const id = `cpn_${ids.ulid(now)}`;
            const review = who.kind === 'ai' || merchant.status !== 'active' ? 'pending' : 'published';
            await q.insert.run({
                id, merchant_id: merchant.id, code: input.code, code_key: input.code_key, title: input.title, description: input.description,
                review_state: review, origin: who.kind,
                expires_at: input.expiry ? input.expiry.expires_at : null,
                expires_precision: input.expiry ? input.expiry.expires_precision : null,
                expiry_basis: input.expiry ? (who.kind === 'staff' && input.expiry_basis === 'submitter' ? 'staff' : input.expiry_basis) : null,
                created_by: who.actor, now,
            });
            for (const r of input.restrictions) await q.restrictionInsert.run({ coupon_id: id, kind: r.kind, value: r.value ?? null, amount_minor: r.amount_minor ?? null, currency: r.currency ?? null, now });
            if (input.hint) await q.hintInsert.run(merchant.id, id, input.hint, who.actor, now);
            await addSource(id, merchant, { kind: who.kind, evidence_url: input.evidence_url, ai_run_id: input.ai_run_id, submitted_by: who.actor });
            await q.history.run(id, null, 'unknown', null, null, 'created', who.actor, now);
            const c = await get(id);
            await publication.emit('coupons.coupon.created', { type: 'coupon', id }, lifecyclePayload(c, { origin: c.origin }), { isPublic: await publiclyListed(c), traceparent });
            await notifyWatchers(c, { exclude: who.actor, traceparent });
            await syncIndex(c, { traceparent });
            return { coupon: c, merchant, duplicate: false, created: true };
        });
    }

    /** Import one OpenVibe.Sources item as a code (inside the importer's transaction). */
    async function importFromSource(merchant, item, parsed, { autoPublish }) {
        const existing = await q.byKey.get(merchant.id, parsed.code_key);
        const src = {
            kind: 'source', evidence_url: item.canonical_url || null, sources_item_id: item.id, sources_item_rev: item.revision,
            source_key: item.source_key, retrieved_at: Date.parse(item.provenance && item.provenance.retrieved_at) || null, submitted_by: 'svc:sources',
        };
        if (existing) {
            const known = (await q.sources.all(existing.id)).find((s) => s.sources_item_id === item.id);
            if (known) await db.prepare('UPDATE coupon_sources SET sources_item_rev = ?, retrieved_at = ?, removed_at = NULL, removed_reason = NULL WHERE id = ?').run(item.revision, src.retrieved_at, known.id);
            else await addSource(existing.id, merchant, src);
            if (existing.expires_at == null && parsed.expiry && existing.status !== 'expired') {
                await q.setExpiry.run(parsed.expiry.expires_at, parsed.expiry.expires_precision, 'source', store.now(), existing.id);
            }
            await recompute(existing.id, { reason: 'evidence', actor: 'svc:sources' });
            return { coupon: await get(existing.id), created: false };
        }
        const now = store.now();
        const id = `cpn_${ids.ulid(now)}`;
        await q.insert.run({
            id, merchant_id: merchant.id, code: parsed.code, code_key: parsed.code_key, title: parsed.title, description: parsed.description,
            review_state: autoPublish && merchant.status === 'active' ? 'published' : 'pending', origin: 'source',
            expires_at: parsed.expiry ? parsed.expiry.expires_at : null,
            expires_precision: parsed.expiry ? parsed.expiry.expires_precision : null,
            expiry_basis: parsed.expiry ? 'source' : null, created_by: 'svc:sources', now,
        });
        for (const r of parsed.restrictions) await q.restrictionInsert.run({ coupon_id: id, kind: r.kind, value: r.value ?? null, amount_minor: r.amount_minor ?? null, currency: r.currency ?? null, now });
        await addSource(id, merchant, src);
        await q.history.run(id, null, 'unknown', null, null, 'created', 'svc:sources', now);
        const c = await get(id);
        await publication.emit('coupons.coupon.created', { type: 'coupon', id }, lifecyclePayload(c, { origin: 'source' }), { isPublic: await publiclyListed(c) });
        await notifyWatchers(c);
        await syncIndex(c);
        return { coupon: c, created: true };
    }

    /** A Sources item was removed: its evidence is withdrawn; a code with no other evidence is disabled. */
    async function withdrawSourceItem(itemId, reason) {
        const rows = await db.prepare('SELECT * FROM coupon_sources WHERE sources_item_id = ? AND removed_at IS NULL').all(itemId);
        for (const s of rows) {
            await db.prepare('UPDATE coupon_sources SET removed_at = ?, removed_reason = ? WHERE id = ?').run(store.now(), String(reason || 'removed at the source').slice(0, 300), s.id);
            const remaining = (await db.prepare('SELECT COUNT(*) AS n FROM coupon_sources WHERE coupon_id = ? AND removed_at IS NULL').get(s.coupon_id)).n;
            if (!remaining) await recompute(s.coupon_id, { reason: 'source_removed', actor: 'svc:sources', forceStatus: 'disabled' });
            else await recompute(s.coupon_id, { reason: 'evidence', actor: 'svc:sources' });
        }
        return rows.length;
    }

    /**
     * Staff/service status change: 'disabled' | 'expired' | 'active' (re-enable: recomputed from
     * reports and time). reported_working / reported_failed cannot be set by anyone.
     */
    async function setStatus(c, target, { actor, note = '', traceparent } = {}) {
        const why = `${actor.startsWith('svc:') ? `service:${actor.slice(4)}` : 'staff'}${note ? `:${text(note, 200)}` : ''}`;
        const force = { disabled: 'disabled', expired: 'expired', active: 'unknown' }[target];
        if (!force) throw new ApiError(422, 'coupon.status_not_settable', 'status can be set to disabled, expired or active only; working/failed come from people\'s reports');
        if (target === 'expired' && c.status === 'disabled') throw new ApiError(409, 'coupon.disabled', 'enable the code before marking it expired');
        if (target === 'active' && c.expires_at != null && c.expires_at <= store.now()) throw new ApiError(409, 'coupon.expiry_passed', 'its known expiry has passed; change the expiry first');
        return await store.tx(async () => {
            const after = await recompute(c.id, { reason: why, actor, forceStatus: force, traceparent });
            // Staff or a staff-capable service acting on someone else's code: the moderation audit log (ADR-022).
            if (after && after.status !== c.status && actor !== c.created_by) await moderated(`coupon.${target === 'active' ? 'enabled' : target}`, c, actor, { reason: note ? text(note, 200) : null, details: { previous: c.status, status: after.status }, traceparent });
            return after;
        });
    }

    /** coupons.moderation.action for a staff or service action (never the submitter; see the outbox in server/app.js). */
    async function moderated(action, c, actor, { reason = null, details = {}, traceparent } = {}) {
        if (!outbox) return null;
        const person = /^usr_/.test(String(actor || '')) ? actor : null;
        return await outbox.moderationAction({ action, target: { type: 'coupon', id: c.id }, actorSubject: person, reason, details: { merchant_id: c.merchant_id, origin: c.origin, ...details } }, { traceparent });
    }

    /** Staff: publish a code that waits for review. */
    async function approve(c, { actor, audit = true, traceparent } = {}) {
        return await store.tx(async () => {
            if ((await q.setReview.run(store.now(), c.id)).changes !== 1) return await get(c.id);
            const after = await get(c.id);
            await q.history.run(c.id, c.status, after.status, c.confidence, after.confidence, 'staff:approved', actor, store.now());
            if (audit && actor !== c.created_by) await moderated('coupon.approved', c, actor, { traceparent });
            await publication.emit('coupons.coupon.updated', { type: 'coupon', id: c.id }, lifecyclePayload(after, { previous_status: c.status, reason: 'approved' }), { isPublic: await publiclyListed(after) });
            await notifyWatchers(after, { exclude: c.created_by, traceparent });
            await syncIndex(after);
            return after;
        });
    }

    /** Staff: set or clear a code's expiry (clear = back to unknown). */
    async function setExpiry(c, value, { actor }) {
        const expiry = value ? parseExpiry(value, store.now()) : null;
        return await store.tx(async () => {
            await q.setExpiry.run(expiry ? expiry.expires_at : null, expiry ? expiry.expires_precision : null, expiry ? 'staff' : null, store.now(), c.id);
            const updated = await get(c.id);
            await publication.emit('coupons.coupon.updated', { type: 'coupon', id: c.id }, lifecyclePayload(updated, { reason: 'expiry_changed' }), { isPublic: await publiclyListed(updated) });
            await recompute(c.id, { reason: 'staff:expiry', actor });
            await syncIndex(await get(c.id));
            return await get(c.id);
        });
    }

    async function addMerchantHint(m, hint, { actor }) {
        const t = text(hint, 300);
        if (!t) throw new ApiError(422, 'hint.empty', 'hint text is required');
        await q.hintInsert.run(m.id, null, t, actor, store.now());
    }

    /**
     * The sweep: record expiries that have passed and let old reports decay. Idempotent.
     * → { expired: [ids], changed: [ids] }
     */
    async function sweep() {
        const now = store.now();
        const expired = [];
        const changed = [];
        for (const { id } of await q.dueExpiry.all(now)) {
            const after = await store.tx(async () => await recompute(id, { reason: 'expiry', actor: 'system' }));
            if (after && after.status === 'expired') expired.push(id);
        }
        const since = now - (confidence.WINDOW_DAYS + 1) * DAY;
        const after = decayCursor;
        let due = await q.decaying.all({ after, since, limit: DECAY_BATCH });
        // Past the last id the walk starts again from the first, up to the codes this run began after.
        if (due.length < DECAY_BATCH && after) {
            due = due.concat((await q.decaying.all({ after: '', since, limit: DECAY_BATCH - due.length })).filter((r) => r.id <= after));
        }
        for (const { id } of due) {
            const r = await store.tx(async () => await recomputed(id, { reason: 'decay', actor: 'system' }));
            if (r.after && r.before && (r.after.status !== r.before.status || r.after.confidence !== r.before.confidence)) changed.push(id);
            decayCursor = id;
        }
        // A short run reached every code: the next one starts from the first.
        if (due.length < DECAY_BATCH) decayCursor = '';
        return { expired, changed };
    }

    /** Counted reports in the window: { worked, failed } (aggregates only, never who). */
    async function reportCounts(id) {
        const out = { worked: 0, failed: 0 };
        for (const r of await q.reportCounts.all(id, store.now() - confidence.WINDOW_DAYS * DAY)) out[r.outcome] = r.n;
        return out;
    }

    /**
     * A code's success over time: the last `weeks` weeks (Monday to Sunday, UTC), oldest first, each a bucket of
     * people whose most recent report that week said it worked or didn't. `null` means fewer than 3 people — too few
     * to show — so one person's report cannot be read off it (weekly.js). Never who reported.
     */
    async function reportWeeks(id, weeks = 12) {
        const from = weekly.weekStarts(store.now(), weeks)[0];
        return weekly.buckets(await q.reportPeopleDays.all(id, from), store.now(), weeks);
    }

    /** A shop's success over time across all its codes: the same weekly buckets, a person once a week. */
    async function merchantWeeks(merchantId, weeks = 12) {
        const from = weekly.weekStarts(store.now(), weeks)[0];
        return weekly.buckets(await q.merchantPeopleDays.all(merchantId, from), store.now(), weeks);
    }

    /**
     * What a shop's store page shows, chosen and read at one instant `now` under ACTIVE_SQL throughout. isDeal is the
     * one rule that tells a product deal from a code for the whole shop (render/pages.js isProductDeal), applied to the
     * index and again to each row read. The codes for the whole shop are chosen on their own, so a shop's product
     * deals, however many and however new, never push one out; then the leading product deals fill the rest of the
     * `limit` (the best code and the About tab read them), and `page` picks one page of `pageSize` product deals.
     * counts are the codes and product deals in active results; a row that left them between the index and its read
     * is neither shown nor counted.
     */
    async function storeSelection(merchantId, { isDeal, now = store.now(), page = 1, pageSize = 20, limit = 200 }) {
        const index = await q.activeIndex.all({ merchant: merchantId, now });
        const codeIds = [], dealIds = [], kind = new Map();
        for (const r of index) { const deal = Boolean(isDeal(r)); kind.set(r.id, deal); (deal ? dealIds : codeIds).push(r.id); }
        const pages = Math.max(1, Math.ceil(dealIds.length / pageSize));
        const at = Math.min(pages, Math.max(1, Math.floor(Number(page)) || 1));
        const leadCodeIds = codeIds.slice(0, limit);
        const leadDealIds = dealIds.slice(0, Math.max(0, limit - leadCodeIds.length));
        const pageIds = dealIds.slice((at - 1) * pageSize, at * pageSize);
        const wanted = [...new Set([...leadCodeIds, ...leadDealIds, ...pageIds])];
        const rows = wanted.length ? await q.activeByIds.all({ merchant: merchantId, ids: wanted, now }) : [];
        const byId = new Map(rows.map((c) => [c.id, c]));
        const gone = new Set(wanted.filter((id) => !byId.has(id) || Boolean(isDeal(byId.get(id))) !== kind.get(id)));
        const pick = (ids) => ids.filter((id) => !gone.has(id)).map((id) => byId.get(id));
        return {
            now, page: at, pages,
            codes: pick(leadCodeIds), deals: pick(leadDealIds), pageDeals: pick(pageIds),
            counts: { codes: codeIds.filter((id) => !gone.has(id)).length, deals: dealIds.filter((id) => !gone.has(id)).length },
        };
    }

    /**
     * The public view of a code. Never includes who submitted or reported it. `now` is the instant the caller chose
     * the code at, so its active flag agrees with that choice.
     */
    async function view(c, { merchant = null, now = store.now() } = {}) {
        const m = merchant || await merchants.byId(c.merchant_id);
        const sources = (await q.sources.all(c.id)).filter((s) => !s.removed_at);
        const iso = (t) => (t == null ? null : new Date(t).toISOString());
        // Report times are published to the hour: enough for "last report 3 hours ago", too coarse
        // to tie a report to the moment someone made it.
        const hour = (t) => (t == null ? null : new Date(Math.floor(t / 3600000) * 3600000).toISOString());
        return {
            id: c.id,
            merchant_id: c.merchant_id,
            code: c.code,
            title: c.title,
            description: c.description,
            status: c.status,
            active: Boolean(m && m.status === 'active' && confidence.isActive(c, now)),
            confidence: c.confidence,
            reports: { ...await reportCounts(c.id), window_days: confidence.WINDOW_DAYS, last_report_at: hour(c.last_report_at), last_worked_at: hour(c.last_worked_at), last_failed_at: hour(c.last_failed_at) },
            expiry: c.expires_at == null
                ? { known: false, expires_at: null, precision: null, basis: null }
                : { known: true, expires_at: iso(c.expires_at), precision: c.expires_precision, basis: c.expiry_basis },
            restrictions: (await restrictionsOf(c.id)).map((r) => (r.kind === 'min_spend'
                ? { kind: r.kind, amount: formatMinor(r.amount_minor, r.currency), amount_minor: r.amount_minor, currency: r.currency }
                : r.kind === 'new_customers_only' ? { kind: r.kind } : { kind: r.kind, value: r.value })),
            hints: m ? (await q.hints.all(m.id, c.id)).map((h) => ({ text: h.text, scope: h.coupon_id ? 'code' : 'merchant' })) : [],
            evidence: sources.map((s) => ({
                kind: s.kind, url: s.evidence_url, merchant_page: Boolean(s.merchant_evidence),
                ...(s.sources_item_id ? { sources_item: s.sources_item_id, retrieved_at: iso(s.retrieved_at) } : {}),
            })),
            origin: c.origin,
            // A source's required attribution ("via DealNews") and whether its terms keep the code out of browser
            // extensions (domain/source-policy.js).
            attribution: attributionOf(sources),
            extension_excluded: hidesFromExtension(sources),
            created_at: iso(c.created_at),
            updated_at: iso(c.updated_at),
            expired_at: iso(c.expired_at),
            url: publication.couponUrl(c),
        };
    }

    return {
        ACTIVE_SQL, parseSubmission, parseExpiry, parseRestrictions, formatMinor, restrictionsText,
        get, submit, checkSubmissionRate, importFromSource, withdrawSourceItem, recompute, setStatus, approve, setExpiry, addMerchantHint, sweep, view,
        restrictionsOf, sourceRefs, reportCounts, activeCount, activeCounts, syncIndex, syncMerchant,
        history: async (id) => await q.historyFor.all(id),
        reportWeeks, merchantWeeks,
        active: async (merchantId) => await q.active.all({ merchant: merchantId, now: store.now() }),
        storeSelection,
        recentlyEnded: async (merchantId, now = store.now()) => await q.recentlyEnded.all({ merchant: merchantId, now }),
        recentActive: async (limit = 30) => await q.recentActive.all({ now: store.now(), limit }),
        endingSoon: async (withinMs, limit = 8) => await q.endingSoon.all({ now: store.now(), until: store.now() + withinMs, limit }),
        reportedWorking: async (limit = 8) => await q.reportedWorking.all({ now: store.now(), limit }),
        /** The front page's numbers: active codes, shops with one, with a stated expiry, ending within, added since, reported working, reports. */
        async homeStats({ endingWithinMs, addedSinceMs, reportsSinceMs }) {
            const now = store.now();
            const r = await q.homeStats.get({ now, until: now + endingWithinMs, since: now - addedSinceMs });
            const n = (x) => Number(x) || 0;
            return { active: n(r.active), shops: n(r.shops), dated: n(r.dated), ending: n(r.ending), added: n(r.added), working: n(r.working), reports: n((await q.reportsSince.get(now - reportsSinceMs)).n) };
        },
        allActive: async () => await q.allActive.all({ now: store.now() }),
        /** One page of the active-results set (scripts/subscribe.js --reconcile). */
        activePage: async ({ limit = 200, offset = 0 } = {}) => await q.activePage.all({ now: store.now(), limit, offset }),
        /** One page of every code, any status (scripts/subscribe.js --reconcile: a code that left active results gets its tombstone). */
        allPage: async ({ limit = 200, offset = 0 } = {}) => await q.allPage.all({ limit, offset }),
        /**
         * One page of a shop's active codes and how many it has in all (the JSON twin of its page, /m/<slug>.json, and
         * the API's /merchants/<id>/coupons), read together in one statement so the rows and the counts always describe
         * the same set of codes. With `extension` the codes whose source keeps them out of browser extensions are not in
         * the rows or the total, and `left_out` counts them (always 0 without it).
         */
        async activeOfMerchant(merchantId, { limit = 200, offset = 0, extension = false } = {}) {
            const found = await q.activeOfMerchantPage.all({ merchant: merchantId, now: store.now(), offset, end: offset + limit,
                extension: Boolean(extension), ext_keys: [...EXTENSION_SOURCE_KEYS] });
            const total = Number(found.length ? found[0].page_total : 0) || 0;
            const left_out = Number(found.length ? found[0].left_out : 0) || 0;
            const rows = found.filter((r) => r.id != null).map(({ page_total, left_out: _l, page_pos, ext_hidden, ...c }) => c);
            return { rows, total, left_out };
        },
        pendingReview: async () => await q.pendingReview.all(),
        pendingOfMerchant: async (merchantId) => (await q.byMerchantPending.all(merchantId)).map((r) => r.id),
        /** Publish the codes that waited only because their merchant was pending (not AI or source codes). */
        async publishWaitingOn(merchant, { actor }) {
            const out = [];
            for (const id of (await q.byMerchantPending.all(merchant.id)).map((r) => r.id)) {
                const c = await get(id);
                if (c.origin === 'member' || c.origin === 'staff') out.push(await approve(c, { actor, audit: false }));  // the shop's approval is the audited action
            }
            return out;
        },
        merchantHints: async (merchantId) => await q.merchantHints.all(merchantId),
        /** How many reports a shop's codes collected since a moment (one per person and code). */
        merchantReportsSince: async (merchantId, sinceMs) => Number((await q.merchantReports.get({ merchant: merchantId, since: sinceMs })).n) || 0,
    };
}

module.exports = { createCoupons, parseSubmission, parseExpiry, parseRestrictions, ACTIVE_SQL, FORBIDDEN_FIELDS };
