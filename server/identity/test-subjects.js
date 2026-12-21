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
    const stats = { subjects: 0, refreshed_at: null, failures: 0 };

    /** Replace the cached list with Network's answer. Throws on any malformed/unavailable answer; keeps the old list. */
    async function refresh() {
        const res = await fetchImpl(`${base}/internal/identity/test-subjects`, {
            headers: { Accept: 'application/json', ...(await tokens.authHeaders()) },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || !Array.isArray(body.subjects)) {
            throw new Error(`Network ${res.status}${body && (body.code || body.error) ? `: ${body.code || body.error}` : ''}`);
        }
        const subjects = [...new Set(body.subjects
            .map((p) => p && p.subject && p.subject.id)
            .filter((id) => SUBJECT_RE.test(String(id))))];
        await store.tx(async () => {
            for (const subject of subjects) {
                await db.prepare(`INSERT INTO test_subject (subject, seen_at) VALUES (?, ?)
                    ON CONFLICT (subject) DO UPDATE SET seen_at = excluded.seen_at`).run(subject, now());
            }
            if (subjects.length) await db.prepare('DELETE FROM test_subject WHERE subject <> ALL(?)').run(subjects);
            else await db.prepare('DELETE FROM test_subject').run();
        });
        stats.subjects = subjects.length;
        stats.refreshed_at = new Date(now()).toISOString();
        return subjects;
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

    return { refresh, mark, start, stop, status: () => ({ ...stats }) };
}

module.exports = { createTestSubjects, REFRESH_MS };
