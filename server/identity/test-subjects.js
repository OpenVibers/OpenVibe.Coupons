'use strict';

/**
 * Test/QA accounts for Coupons' public surfaces (OpenVibe.Network users.is_test).
 *
 * The identity authority lists every account marked is_test at GET /internal/identity/test-subjects
 * (identity.subject.resolve). The subject ids are cached in test_subject and public feed queries exclude coupons
 * they authored in SQL, so Network (which receives feed rows as system rows) never sees QA-authored coupons and no
 * identity is exposed. A failed refresh keeps the last good list; a successful empty answer unmarks everyone.
 */
const { serviceAuth } = require('openvibe-contracts');

const AUDIENCE = 'openvibe.network';
const SCOPE = 'identity.subject.resolve';
const TIMEOUT_MS = 5000;
const REFRESH_MS = 60 * 60 * 1000;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createTestSubjects({ config, store, fetchImpl = globalThis.fetch, log = console, now = () => Date.now() } = {}) {
    const base = String(config.networkInternalUrl || '').replace(/\/+$/, '');
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: AUDIENCE,
        scope: SCOPE,
        fetchImpl,
    });
    const db = store.db;
    let timer = null;
    let ready = false;
    const stats = { subjects: 0, refreshed_at: null, failures: 0, ready: false };

    /**
     * Replace the cached list with Network's answer. Throws on any malformed/unavailable answer; keeps the old
     * list and its ready state. A cold outage or missing grant leaves ready=false so public feed reads fail closed.
     */
    async function refresh() {
        const res = await fetchImpl(`${base}/internal/identity/test-subjects`, {
            headers: { Accept: 'application/json', ...(await tokens.authHeaders()) },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || typeof body !== 'object' || !Array.isArray(body.subjects)) {
            throw new Error(`Network ${res.status}${body && (body.code || body.error) ? `: ${body.code || body.error}` : ''}`);
        }
        // A malformed entry makes the whole answer untrusted: never clear or partially replace QA exclusions.
        const subjects = [];
        for (const p of body.subjects) {
            const subj = p && typeof p === 'object' ? p.subject : null;
            const id = subj && typeof subj === 'object' ? subj.id : null;
            if (!id || (subj.type !== undefined && subj.type !== 'user') || typeof id !== 'string' || !SUBJECT_RE.test(id)) {
                throw new Error('Network test-subjects: malformed answer');
            }
            subjects.push(id);
        }
        const unique = [...new Set(subjects)];
        await store.tx(async () => {
            for (const subject of unique) {
                await db.prepare(`INSERT INTO test_subject (subject, seen_at) VALUES (?, ?)
                    ON CONFLICT (subject) DO UPDATE SET seen_at = excluded.seen_at`).run(subject, now());
            }
            if (unique.length) await db.prepare('DELETE FROM test_subject WHERE subject <> ALL(?)').run(unique);
            else await db.prepare('DELETE FROM test_subject').run();
        });
        ready = true;
        stats.subjects = unique.length;
        stats.refreshed_at = new Date(now()).toISOString();
        stats.ready = true;
        return unique;
    }

    /** True once at least one authoritative Network sync succeeded (even with an empty test-account list). */
    function isReady() { return ready; }

    /**
     * Is this actor QA? A known QA username is recorded before the write (so it cannot enter in a gap before
     * marking); otherwise the authoritative cached test_subject list decides. Returns true only for valid user ids.
     */
    async function identify(subject, { username = null } = {}) {
        const id = String(subject || '');
        if (!SUBJECT_RE.test(id)) return false;
        if (/^(?:ovprobe_|ovqa)/i.test(String(username || ''))) {
            await mark(id).catch(() => {});
            return true;
        }
        const row = await db.prepare('SELECT 1 AS qa FROM test_subject WHERE subject = ?').get(id);
        return Boolean(row);
    }

    /** Record one subject identified as QA (for example a signed-in ovqa/ovprobe_ submission before the next sync). */
    async function mark(subject) {
        if (!SUBJECT_RE.test(String(subject || ''))) return false;
        await db.prepare(`INSERT INTO test_subject (subject, seen_at) VALUES (?, ?)
            ON CONFLICT (subject) DO UPDATE SET seen_at = excluded.seen_at`).run(String(subject), now());
        return true;
    }

    /** Refresh hourly; a failure keeps the last good list. */
    function start({ refreshNow = true } = {}) {
        if (timer) return timer;
        if (refreshNow) refresh().catch((err) => { stats.failures++; log.warn && log.warn('[Test accounts] refresh failed:', err.message); });
        timer = setInterval(() => {
            refresh().catch((err) => { stats.failures++; log.warn && log.warn('[Test accounts] refresh failed:', err.message); });
        }, REFRESH_MS);
        if (timer.unref) timer.unref();
        return timer;
    }

    function stop() { if (timer) clearInterval(timer); timer = null; }

    return { refresh, mark, identify, start, stop, isReady, status: () => ({ ...stats }) };
}

module.exports = { createTestSubjects, REFRESH_MS };
