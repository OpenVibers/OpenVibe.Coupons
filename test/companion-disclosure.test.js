'use strict';
/**
 * /companion is the privacy notice the Companion's store answers name (OpenVibe.Extensions store/privacy.md). It must
 * say what the released extension really asks for, talks to and keeps, not what an earlier, smaller one did.
 *
 * MANIFEST is recorded from OpenVibers/OpenVibe.Extensions main, browser/manifest.json 0.9.2 (plus the Chrome-only
 * sidePanel its pack adds). It is the outside fact this page is checked against: when a release changes it, update
 * it here and the page with it.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const MANIFEST = {
    version: '0.9.2',
    permissions: ['activeTab', 'identity', 'scripting', 'storage', 'alarms', 'clipboardWrite', 'offscreen', 'sidePanel'],
    host_permissions: ['https://openvibe.coupons/*', 'https://openvibe.network/*', 'https://openvibe.codes/*',
        'https://openvibe.chat/*', 'https://openvibe.locker/*', 'https://openvibe.email/*'],
};

// What the 0.5-era page said and 0.9.2 made untrue: it has a service worker, a sign-in and Locker keys.
const STALE = [/no background process/i, /Stored:<\/strong> only the optional connection token/i, /holds no OpenVibe sign-in/i];

function section(html, id) {
    const at = html.indexOf(`<h2 id="${id}">`);
    assert.ok(at >= 0, `the page has #${id}`);
    const end = html.indexOf('<h2', at + 4);
    return html.slice(at, end < 0 ? undefined : end);
}

(async () => {
    const t = await boot();

    await check('/companion names every permission and every origin the released Companion has', async () => {
        const r = await t.get('/companion');
        assert.strictEqual(r.status, 200);
        const notice = section(r.text, 'privacy');
        assert.ok(notice.includes(`Companion ${MANIFEST.version}`), 'it says which release it describes');
        for (const p of MANIFEST.permissions) assert.ok(notice.includes(`<code>${p}</code>`), `permission ${p}`);
        for (const hp of MANIFEST.host_permissions) {
            const host = new URL(hp.replace('/*', '/')).hostname;
            assert.ok(notice.includes(`<code>${host}</code>`), `origin ${host}`);
        }
        assert.ok(notice.includes('<code>openvibe.live</code>'), 'the one framed origin');
        assert.match(notice, /refresh token kept on this device, never synced/);
        assert.match(notice, /Locker keys only in memory/);
        assert.match(notice, /Never the page's address, your cookies or your OpenVibe sign-in/);
        for (const re of STALE) assert.doesNotMatch(notice, re);
    });

    await check('no other page repeats the old claims (the /about Companion paragraph, the Markdown twins)', async () => {
        for (const url of ['/about', '/companion', '/about.md', '/companion.md']) {
            const r = await t.get(url);
            assert.strictEqual(r.status, 200, url);
            for (const re of STALE) assert.doesNotMatch(r.text, re, `${url}: ${re}`);
        }
        assert.match((await t.get('/about')).text, /never sends this site your OpenVibe sign-in/);
        assert.match((await t.get('/companion.md')).text, /openvibe\.locker/, 'the twin carries the same notice');
    });

    await done(t);
})();
