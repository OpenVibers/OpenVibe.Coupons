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

// Recorded from the same 0.9.2 code (browser/background.js, lib/network-api.js, lib/locker-api.js, lib/mail-api.js,
// lib/config.js): every origin a request carries the person's sign-in (a Bearer token) to. openvibe.run is the
// sign-in approvals' RUN_ORIGIN (createFillClient); it is no host permission, but the code sends there.
const SIGNED_IN_ORIGINS = ['openvibe.network', 'openvibe.chat', 'openvibe.codes', 'openvibe.locker', 'openvibe.email', 'openvibe.run'];

// What the 0.5-era page said and 0.9.2 made untrue: it has a service worker, a sign-in and Locker keys. And what
// this notice first said that 0.9.2 also makes untrue: opening the popup injects lib/mask.js and lib/mask-fill.js
// into the tab (popup.js installMaskFill), and the sign-in goes to Locker, Mail and Run too.
const STALE = [/no background process/i, /Stored:<\/strong> only the optional connection token/i, /holds no OpenVibe sign-in/i,
    /puts nothing into the pages you visit on its own/i, /packaged code in that tab when you press a button/i,
    /sign-in goes with the side panel's requests to OpenVibe\.Network, OpenVibe\.Chat and OpenVibe\.Codes\./i];

function item(notice, label) {
    const at = notice.indexOf(`<li><strong>${label}`);
    assert.ok(at >= 0, `the notice has "${label}"`);
    return notice.slice(at, notice.indexOf('</li>', at));
}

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
        assert.match(notice, /a refresh token and your account's id, username and name kept on this device, never synced/);
        assert.match(notice, /Locker keys only in memory/);
        assert.match(notice, /Never the page's address, your cookies or your OpenVibe sign-in/);
        for (const re of STALE) assert.doesNotMatch(notice, re);
    });

    await check('/companion says everywhere the sign-in goes, what opening it puts into the tab and what Mail gets', async () => {
        const notice = section((await t.get('/companion')).text, 'privacy');
        const talks = item(notice, 'It talks only to OpenVibe');
        const signedIn = item(notice, 'Sent only if you sign in');
        for (const host of SIGNED_IN_ORIGINS) {
            assert.ok(talks.includes(`<code>${host}</code>`), `it talks to ${host}`);
            assert.ok(signedIn.includes(`<code>${host}</code>`), `the sign-in goes to ${host}`);
        }
        // popup.js: opening the Companion on a tab installs the mask button there; lib/mask-fill.js then reads the
        // focused email field's form (its words, its button, how many password boxes) to tell sign-up from sign-in.
        assert.match(item(notice, 'Permissions'), /when you open the Companion on a tab it puts its “Use a mask” button into that tab's email fields/);
        assert.match(item(notice, 'Read from the page'), /the form around an email field you click into[^<]*stays in your browser/);
        // lib/mask-service.js fill → mail.createMask(label): the site's name goes to OpenVibe.Mail as the label.
        assert.match(signedIn, /the site's name \(its hostname without <code>www\.<\/code>\) goes to <code>openvibe\.email<\/code> as the new mask's label/);
        // A sign-in approval seals the login to your other computer's key and sends it through openvibe.run.
        assert.match(signedIn, /sealed to that computer's key/);
        // storage.local also holds the account (id, username, name) and the sites masks are turned off for.
        const stored = item(notice, 'Stored on this device');
        assert.match(stored, /your account's id, username and name/);
        assert.match(stored, /the sites you turned masks off for/);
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
