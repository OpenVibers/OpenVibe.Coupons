'use strict';

/**
 * OpenVibe.Coupons's glossary (plan-link-graph-1218 piece 7): a per-site, indexable glossary built from the
 * network's term registry (OpenVibe.Network GET /api/v1/terms, the terms every site's shared linker knows).
 * Only terms whose official target is an openvibe.coupons page belong here, so the page and its DefinedTerm
 * data carry the same facts the registry serves everywhere, with a short process cache and an honest empty
 * state while Network is unavailable. Never clones the registry; never invents a term.
 */
const express = require('express');

const DEFAULT_SUMMARY = 'Official page on the OpenVibe network.';
const TTL_MS = 5 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 4000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TERMS = 5000;

const cleanText = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** Whether a registry term belongs on Coupons' glossary: its target is an openvibe.coupons page (only our pages). */
function isCouponTerm(t) {
    if (!t || typeof t !== 'object') return false;
    let url;
    try { url = new URL(String(t.url || '')); } catch { return false; }
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return host === 'openvibe.coupons' || host === 'www.openvibe.coupons';
}

/** Keep only safe, well-formed Coupons terms, in a stable label order. */
function cleanTerms(payload) {
    const list = payload && Array.isArray(payload.terms) ? payload.terms : [];
    const seen = new Set();
    const out = [];
    const limit = Math.min(list.length, MAX_TERMS);
    for (let i = 0; i < limit; i++) {
        const t = list[i];
        if (!isCouponTerm(t)) continue;
        let url;
        try { url = new URL(String(t.url)).href; } catch { continue; }
        const id = cleanText(t.id, 120);
        const label = cleanText(t.label, 120);
        if (!id || !label || url.length > 500 || seen.has(id) || seen.has(url)) continue;
        seen.add(id);
        seen.add(url);
        const summary = cleanText(t.summary, 240) || DEFAULT_SUMMARY;
        const item = { id, label, url, summary, site: cleanText(t.site, 40), kind: cleanText(t.kind, 40) };
        if (typeof t.sameAs === 'string') {
            try {
                const same = new URL(t.sameAs);
                if (same.protocol === 'https:' && !same.username && !same.password && same.href.length <= 500) item.sameAs = same.href;
            } catch { /* optional */ }
        }
        out.push(item);
    }
    out.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    return out;
}

async function readJsonBounded(res, maxBytes = MAX_BODY_BYTES) {
    const headerLen = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN;
    if (Number.isFinite(headerLen) && headerLen > maxBytes) throw new Error('terms registry too large');
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
                total += chunk.length;
                if (total > maxBytes) { try { await reader.cancel(); } catch { /* */ } throw new Error('terms registry too large'); }
                chunks.push(chunk);
            }
        } finally { try { reader.releaseLock(); } catch { /* */ } }
        return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    }
    if (typeof res.text === 'function') {
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('terms registry too large');
        return JSON.parse(text);
    }
    if (typeof res.json === 'function') return await res.json();
    throw new Error('terms registry unreadable');
}

function createGlossary({ fetchImpl, termsUrl, timeoutMs = TIMEOUT_MS, ttlMs = TTL_MS, staleMs = STALE_MS, now = () => Date.now(), log = console } = {}) {
    const fetcher = fetchImpl || ((...args) => globalThis.fetch(...args));
    let cached = null;
    let pending = null;

    async function load() {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetcher(termsUrl, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
            if (!res || !res.ok) throw new Error(`terms registry ${res && res.status}`);
            const body = await readJsonBounded(res);
            if (!body || typeof body !== 'object' || !Array.isArray(body.terms)) throw new Error('terms registry malformed');
            return { version: cleanText(body.version, 80) || null, terms: cleanTerms(body), at: now(), fallback: false };
        } finally {
            clearTimeout(timer);
        }
    }

    const fallbackAnswer = (at = now()) => ({ version: null, terms: [], at, fallback: true });
    const registryExpiresAt = (g) => g && !g.fallback ? g.at + staleMs : Infinity;

    const fresh = () => {
        if (!cached) return false;
        const age = now() - cached.at;
        if (cached.fallback) return age < ttlMs || (cached.retryAt && now() < cached.retryAt);
        return age < staleMs && (age < ttlMs || (cached.retryAt && now() < cached.retryAt));
    };

    async function refresh() {
        if (pending) return pending;
        pending = Promise.resolve().then(load).then(
            (v) => { cached = v; return v; },
            (err) => {
                const at = now();
                if (cached && (at - cached.at < staleMs || cached.fallback)) {
                    // Keep serving the last good registry answer (or the empty retry state) and retry after the TTL.
                    cached = { ...cached, retryAt: at + ttlMs };
                    return cached;
                }
                if (log && typeof log.warn === 'function') log.warn('[glossary] term registry unavailable:', (err && err.message) || 'error');
                cached = fallbackAnswer(at);
                return cached;
            },
        ).finally(() => { pending = null; });
        return pending;
    }

    async function get() {
        if (fresh()) return cached;
        return await refresh();
    }

    /** How long this answer may be cached without crossing the registry stale limit. */
    function cacheTtlMs(g, t = now()) {
        if (!g || g.fallback) return 0;
        return Math.max(0, Math.min(ttlMs, registryExpiresAt(g) - t));
    }

    const encode = ({ version, terms }) => JSON.stringify({
        version,
        terms: terms.map(({ id, label, summary, url, site, kind, sameAs }) => ({ id, label, summary, url, site, kind, ...(sameAs ? { sameAs } : {}) })),
    });

    return { get, refresh, cacheTtlMs, registryExpiresAt, fallbackAnswer, encode, termsUrl };
}

/** Mount GET /api/glossary (JSON) for a glossary instance. */
function createGlossaryApiRoutes({ glossary }) {
    const router = express.Router();
    router.get('/api/glossary', (req, res, next) => {
        Promise.resolve().then(async () => {
            const g = await glossary.get();
            const ttl = glossary.cacheTtlMs(g);
            if (!g.fallback && ttl > 0) res.set('Cache-Control', `public, max-age=${Math.max(0, Math.floor(Math.min(300000, ttl) / 1000))}`);
            else res.set('Cache-Control', 'no-store');
            res.type('json').send(glossary.encode(g));
        }).catch(next);
    });
    return router;
}

module.exports = { createGlossary, createGlossaryApiRoutes, cleanTerms, isCouponTerm, DEFAULT_SUMMARY, TTL_MS, STALE_MS, TIMEOUT_MS, MAX_BODY_BYTES, MAX_TERMS };
