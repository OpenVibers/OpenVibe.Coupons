'use strict';

/** Network is the QA identity authority. Only booleans reach coupon provenance, and none leave the feed. */
const { serviceAuth } = require('openvibe-contracts');

const AUDIENCE = 'openvibe.network';
const SCOPE = 'identity.subject.resolve';
const TIMEOUT_MS = 5000;
const REFRESH_MS = 60 * 60 * 1000;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function matchesUser(projection, id) {
    return projection && projection.subject && projection.subject.type === 'user'
        && projection.subject.id === id && typeof projection.is_test === 'boolean'
        && (projection.deleted === undefined || typeof projection.deleted === 'boolean');
}

function createTestSubjects({ config, store, fetchImpl = globalThis.fetch, log = console, now = () => Date.now() } = {}) {
    const base = String(config.networkInternalUrl || '').replace(/\/+$/, '');
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: AUDIENCE, scope: SCOPE, fetchImpl,
    });
    const db = store.db;
    let timer = null;
    let inFlight = null;
    const stats = { subjects: 0, refreshed_at: null, failures: 0, ready: false };

    async function sync() {
        const startedAt = now();
        const res = await fetchImpl(`${base}/internal/identity/test-subjects`, {
            headers: { Accept: 'application/json', ...(await tokens.authHeaders()) },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok || !Array.isArray(body?.subjects)) throw new Error('Network test-subjects: unavailable');
        const active = new Set();
        const known = new Set();
        for (const projection of body.subjects) {
            const id = projection?.subject?.id;
            if (typeof id !== 'string' || !SUBJECT_RE.test(id) || !matchesUser(projection, id) || !projection.is_test) {
                throw new Error('Network test-subjects: malformed answer');
            }
            known.add(id);
            // The authority keeps QA tombstones; keep their non-identifying provenance, not their IDs.
            if (!projection.deleted) active.add(id);
        }
        const subjects = [...active];
        await store.tx(async () => {
            await db.exec('DELETE FROM test_subject WHERE NOT (subject = ANY($1::text[]))', [subjects]);
            await db.exec(`INSERT INTO test_subject (subject, seen_at)
                SELECT subject, $2 FROM unnest($1::text[]) AS ids(subject)
                ON CONFLICT (subject) DO UPDATE SET seen_at = excluded.seen_at`, [subjects, startedAt]);
            for (const [table, column] of [['coupons', 'created_by'], ['coupon_sources', 'submitted_by']]) {
                await db.exec(`UPDATE ${table} SET qa = true WHERE qa IS DISTINCT FROM true AND ${column} = ANY($1::text[])`, [[...known]]);
                // Only a complete list can settle pending people not on it; never clear a durable positive.
                await db.exec(`UPDATE ${table} SET qa = false WHERE qa IS NULL AND ${column} IS NOT NULL AND created_at <= $1`, [startedAt]);
            }
        });
        stats.subjects = subjects.length;
        stats.refreshed_at = new Date(now()).toISOString();
        stats.ready = true;
        return subjects;
    }

    /** Single in-flight authoritative refresh prevents an older response replacing a newer list. */
    function refresh() {
        if (!inFlight) inFlight = sync().finally(() => { inFlight = null; });
        return inFlight;
    }

    /** A scoped, minimally projected authority read. Unknown stays unknown, not ordinary. */
    async function classifications(subjects) {
        const ids = [...new Set(subjects)].filter((id) => typeof id === 'string' && SUBJECT_RE.test(id));
        const out = new Map();
        if (!ids.length || !config.oauth.clientSecret) return out;
        try {
            const res = await fetchImpl(`${base}/internal/identity/resolve-batch`, {
                method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(await tokens.authHeaders()) },
                body: JSON.stringify({ subject_ids: ids }), signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            if (!res.ok) return out;
            const body = await res.json();
            for (const id of ids) {
                const result = body?.results?.[id];
                if (matchesUser(result, id)) out.set(id, { qa: result.is_test, deleted: result.deleted === true });
            }
        } catch { /* ordinary catalogue writes and erasure remain available; unresolved provenance is not public */ }
        return out;
    }

    /** A positive classification is monotonic on existing provenance, independently of future cache refresh/erasure. */
    async function mark(subject) {
        if (!SUBJECT_RE.test(String(subject || ''))) return false;
        await store.tx(async () => {
            await db.exec(`INSERT INTO test_subject (subject, seen_at) VALUES ($1, $2)
                ON CONFLICT (subject) DO UPDATE SET seen_at = excluded.seen_at`, [subject, now()]);
            await db.exec('UPDATE coupons SET qa = true WHERE created_by = $1 AND qa IS DISTINCT FROM true', [subject]);
            await db.exec('UPDATE coupon_sources SET qa = true WHERE submitted_by = $1 AND qa IS DISTINCT FROM true', [subject]);
        });
        return true;
    }

    async function identify(subject, { username = null } = {}) {
        if (!SUBJECT_RE.test(String(subject || ''))) return null;
        if (/^(?:ovprobe_|ovqa)/i.test(String(username || ''))) return await mark(subject);
        if (await db.maybe('SELECT 1 FROM test_subject WHERE subject = $1', [subject])) return true;
        const proof = (await classifications([subject])).get(subject);
        if (!proof) return null;
        if (proof.qa && !proof.deleted) await mark(subject);
        return proof.qa;
    }

    function start({ refreshNow = true } = {}) {
        if (timer) return timer;
        const check = () => refresh().catch((err) => { stats.failures++; log.warn && log.warn('[Test accounts] refresh failed:', err.message); });
        if (refreshNow) check();
        timer = setInterval(check, REFRESH_MS);
        if (timer.unref) timer.unref();
        return timer;
    }

    function stop() { if (timer) clearInterval(timer); timer = null; }

    return { refresh, mark, identify, classifications, start, stop, isReady: () => stats.ready, status: () => ({ ...stats }) };
}

module.exports = { createTestSubjects, REFRESH_MS };
