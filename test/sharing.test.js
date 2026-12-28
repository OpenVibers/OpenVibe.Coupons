'use strict';
/**
 * Sharing a watched-shops list (design 2026-11-06, visibility step 6): the one Share sheet (openvibe-sdk/share)
 * and the one check, canView, on the list's page.
 *
 *   - the list is Only me; opening /watching makes its share row at the person's default and shows the Share button;
 *   - Anyone with the link reads the list, and the owner's own page stays private;
 *   - Specific people shows the gate, never a shop's name, to somebody not on the list;
 *   - the default moves the existing list;
 *   - a list is never on a gathered page: not the sitemap, not llms.txt.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const sharing = require('../server/sharing');
const pages = require('../server/render/pages');
const { createPublicRoutes } = require('../server/http/public');

(async () => {
    const t = await boot();
    try {
        await check('the sharing wiring loads: lists are never Everyone', async () => {
            assert.strictEqual(sharing.SERVICE, 'coupons');
            assert.strictEqual(sharing.KIND, 'watchlist');
            assert.deepStrictEqual(sharing.OFFERED, ['private', 'link', 'people']);
            assert.strictEqual(sharing.shareViewer({ kind: 'anonymous' }), null);
            assert.deepStrictEqual(sharing.shareViewer({ kind: 'user', subject: 'usr_x', staff: true }), { subject: { type: 'user', id: 'usr_x' }, staff: false });
            assert.strictEqual(typeof createPublicRoutes, 'function');
            assert.strictEqual(typeof pages.watchingGate, 'function');
        });
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');
        const acme = await t.merchant({ name: 'Acme Outdoors', host: 'acme-outdoors.com' });

        const call = (p, o = {}) => {
            const { headers, ...rest } = o;
            return t.get(p, { ...rest, headers: { 'x-requested-with': 'ov-share', ...(headers || {}) } });
        };
        const share = (id, o = {}) => call(`/api/v1/watchlist/${encodeURIComponent(id)}/share`, o);
        const setShare = async (id, body, as) => {
            const first = await share(id, { as });
            assert.strictEqual(first.status, 200, first.text);
            const etag = first.headers.get('etag');
            assert.ok(etag);
            return await share(id, { as, method: 'PUT', json: body, headers: { 'if-match': etag } });
        };
        const audienceRow = async (id) => await t.ctx.store.db.maybe(
            'SELECT audience FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', ['coupons', 'watchlist', id]);

        await check('the list is Only me; opening /watching makes its share row and shows the Share button', async () => {
            const watched = await t.get(`/m/${acme.slug}/watch`, { as: kim, form: { csrf: t.csrf(kim), action: 'watch' } });
            assert.strictEqual(watched.status, 303, watched.text);
            assert.strictEqual(await audienceRow(kim.subject), null, 'no row before the owner opens the list');
            const mine = await t.get('/watching', { as: kim });
            assert.strictEqual(mine.status, 200, mine.text);
            assert.deepStrictEqual(await audienceRow(kim.subject), { audience: 'private' });
            assert.ok(mine.text.includes('data-ov-share-sheet') && mine.text.includes('data-kind="watchlist"'));
            assert.ok(mine.text.includes('ov-share.js'));
            assert.ok(mine.text.includes('Acme Outdoors'));
            assert.ok(mine.text.includes('Private to you.'), 'an Only me list says it is private');
            const other = await t.get(`/watching/${kim.subject}`, { as: bo });
            assert.strictEqual(other.status, 404);
            assert.ok(!other.text.includes('Acme Outdoors'), 'the list is never shown to somebody else');
            assert.strictEqual((await t.get(`/watching/${kim.subject}`)).status, 404);
        });

        await check('Anyone with the link reads the list', async () => {
            const saved = await setShare(kim.subject, { audience: 'link' }, kim);
            assert.strictEqual(saved.status, 200, saved.text);
            const guest = await t.get(`/watching/${kim.subject}`);
            assert.strictEqual(guest.status, 200, guest.text);
            assert.ok(guest.text.includes('Acme Outdoors'));
            assert.ok(guest.text.includes('Anyone with the link'));
            assert.ok(!guest.text.includes('data-ov-share-sheet'), 'a reader gets no Share sheet');
            assert.ok(!guest.text.includes('action="/watching/defaults"'), 'a reader changes nothing');
            const own = await t.get('/watching', { as: kim });
            assert.ok(own.text.includes('Anyone with the link can open this list.'), 'the owner reads who can open it');
            assert.ok(!own.text.includes('Private to you'), 'a link list never says it is private');
        });

        await check('a share lookup that fails never tells the owner the list is private', async () => {
            const lee = t.network.addUser('lee');
            await t.get(`/m/${acme.slug}/watch`, { as: lee, form: { csrf: t.csrf(lee), action: 'watch' } });
            assert.strictEqual((await t.get('/watching', { as: lee })).status, 200);
            assert.strictEqual((await setShare(lee.subject, { audience: 'link' }, lee)).status, 200);
            const { shareOf, audienceOf } = t.ctx.sharing;
            t.ctx.sharing.shareOf = async () => { throw new Error('the database is away'); };
            t.ctx.sharing.audienceOf = async () => { throw new Error('the database is away'); };
            try {
                for (const path of ['/watching', `/watching/${lee.subject}`]) {
                    const own = await t.get(path, { as: lee });
                    assert.strictEqual(own.status, 200, own.text);
                    assert.ok(!own.text.includes('Private to you'), `${path}: a failed lookup is not "private"`);
                    assert.ok(!own.text.includes('<span class="badge">Only me</span>'), `${path}: nor "Only me"`);
                    assert.ok(own.text.includes('Who can open this list could not be checked just now.'), `${path}: it says it could not tell`);
                }
                const guest = await t.get(`/watching/${lee.subject}`);
                assert.strictEqual(guest.status, 200, guest.text);
                assert.ok(!guest.text.includes('<span class="badge">Only me</span>'), 'a reader is not told a list they read is Only me');
            } finally {
                Object.assign(t.ctx.sharing, { shareOf, audienceOf });
            }
            assert.deepStrictEqual(await audienceRow(lee.subject), { audience: 'link' }, 'the row is untouched');
            assert.ok((await t.get('/watching', { as: lee })).text.includes('Anyone with the link can open this list.'));

            // The row appears between the read and the register (another request made it): the row says, not the default.
            let reads = 0;
            t.ctx.sharing.shareOf = async (id) => (reads++ === 0 ? null : await shareOf(id));
            try {
                const raced = await t.get('/watching', { as: lee });
                assert.strictEqual(raced.status, 200, raced.text);
                assert.ok(raced.text.includes('Anyone with the link can open this list.') && !raced.text.includes('Private to you'), 'a register that lost the race reads the row');
            } finally {
                t.ctx.sharing.shareOf = shareOf;
            }
        });

        await check('Specific people: a viewer reads, a stranger gets the gate', async () => {
            const saved = await setShare(kim.subject, { audience: 'people', members: [{ name: 'bo', role: 'viewer' }] }, kim);
            assert.strictEqual(saved.status, 200, saved.text);
            const viewer = await t.get(`/watching/${kim.subject}`, { as: bo });
            assert.strictEqual(viewer.status, 200, viewer.text);
            assert.ok(viewer.text.includes('Specific people'));
            const own = await t.get('/watching', { as: kim });
            assert.ok(own.text.includes('Specific people can open this list.'), 'the owner reads who can open it');
            assert.ok(!own.text.includes('Private to you'), 'a Specific people list never says it is private');
            const stranger = t.network.addUser('di');
            const gate = await t.get(`/watching/${kim.subject}`, { as: stranger });
            assert.strictEqual(gate.status, 404);
            assert.ok(gate.text.includes('shared with specific people'));
            assert.ok(!gate.text.includes('Acme Outdoors'), 'the gate never shows a shop');
            assert.ok(gate.text.includes('data-ov-share-gate'));
        });

        await check('the default moves the existing list', async () => {
            const saved = await t.get('/watching/defaults', { as: kim, form: { csrf: t.csrf(kim), audience: 'link' } });
            assert.strictEqual(saved.status, 303, saved.text);
            assert.deepStrictEqual(await audienceRow(kim.subject), { audience: 'link' });
            const own = await t.get('/watching', { as: kim });
            assert.ok(own.text.includes('Who can open your list'), 'the default is on the product page');
            assert.ok(own.text.includes('Anyone with the link can open this list.') && !own.text.includes('Private to you'), 'the Save moves the line too');
        });

        await check('a list is never on a gathered page: not the sitemap, not llms.txt', async () => {
            assert.ok(!(await t.get('/sitemap.xml')).text.includes(kim.subject));
            assert.ok(!(await t.get('/llms.txt')).text.includes(kim.subject));
        });

        done();
    } finally {
        await t.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
