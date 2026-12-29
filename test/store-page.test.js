'use strict';
/**
 * The store page (server/render/store.js): the best code and how it is chosen, the status wording at 0, 4, 5 and
 * 23 reports, the 30-day rule, a shop with no codes, the report forms, and the words the page never uses.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

/** A code of a shop, submitted the way a member submits one. */
async function submitCode(t, user, slug, code, title, extra) {
    const form = Object.assign({ csrf: t.csrf(user), merchant: slug, code, title, expires: '' }, extra || {});
    const r = await t.get('/submit', { as: user, form });
    const err = /<div class="errors"[\s\S]*?<\/div>/.exec(r.text);
    assert.strictEqual(r.status, 201, 'submit ' + code + ': ' + r.status + ' ' + (err ? err[0] : r.text.slice(0, 300)));
    return (await t.ctx.store.db.prepare('SELECT id FROM coupons WHERE code = ?').get(code)).id;
}

/** People report on a code: one report each, so each counts as one person. */
async function report(t, codeId, outcome, times) {
    for (let i = 0; i < times; i++) {
        const who = t.network.addUser('reporter-' + i + '-' + Math.random().toString(36).slice(2, 7));
        const r = await t.get('/c/' + codeId + '/report', { as: who, form: { csrf: t.csrf(who), outcome, back: '/' } });
        assert.strictEqual(r.status, 303, 'report on ' + codeId + ': ' + r.status + ' ' + r.text.slice(0, 200));
    }
}

/** The code the page shows first: the one inside the best-code card. */
function bestCardCode(html) {
    const card = html.slice(html.indexOf('id="cpn-best-card"'));
    const m = /<code class="cpn-codetext" id="[^"]+">([^<]+)</.exec(card);
    return m ? m[1] : null;
}

/**
 * The app's clock (test/helpers/boot.js makeClock), which can also tick: while it ticks, every read of it is a
 * millisecond after the one before, the way a real clock moves on while a request is answered.
 */
function tickingClock(start = Date.parse('2026-09-22T12:00:00Z')) {
    let at = start, ticking = false;
    return { now: () => (ticking ? at++ : at), advance: (ms) => { at += ms; return at; }, set: (v) => { at = v; }, tick: (on) => { ticking = on; } };
}

(async () => {
    const t = await boot({ clock: tickingClock() });
    const alice = t.network.addUser('alice');

    await check('the best code is the one with the most evidence of working', async () => {
        const shop = await t.merchant({ name: 'Every Plate', host: 'everyplate.com' });
        const best = await submitCode(t, alice, shop.slug, 'SAVE20', '20% off');
        const runnerUp = await submitCode(t, alice, shop.slug, 'HALFOFF', '15% off');
        const five = await submitCode(t, alice, shop.slug, 'TENOFF', '10% off');
        const four = await submitCode(t, alice, shop.slug, 'FOUR', '5% off');
        const stale = await submitCode(t, alice, shop.slug, 'STALE', 'Old code');
        await submitCode(t, alice, shop.slug, 'NONE', 'Free shipping');
        // 20 of 23 people said SAVE20 worked (87%); 8 of 10 said HALFOFF worked (80%).
        await report(t, best, 'worked', 20);
        await report(t, best, 'failed', 3);
        await report(t, runnerUp, 'worked', 8);
        await report(t, runnerUp, 'failed', 2);
        await report(t, five, 'worked', 3);
        await report(t, five, 'failed', 2);
        await report(t, four, 'worked', 4);
        await report(t, stale, 'worked', 1);

        const page = await t.get('/m/' + shop.slug);
        assert.strictEqual(page.status, 200);
        const html = page.text;
        assert.strictEqual(bestCardCode(html), 'SAVE20', 'the code with the highest share of people who said it worked');
        assert.match(html, /87% worked \(23 reports\)/, 'the rate and its sample size');
        assert.match(html, /87% worked \(23 reports\) · last worked today/, 'the best code also says when it last worked');
        assert.match(html, /80% worked \(10 reports\)/);
        assert.match(html, /60% worked \(5 reports\)/, 'five reports are enough for a rate');
        assert.match(html, /Validity unknown \(4 reports\)/, 'under five reports: only that validity is unknown');
        assert.match(html, /No reports yet/, 'a code nobody reported on says so, not "Validity unknown"');
        assert.doesNotMatch(html, /Validity unknown \(0 reports\)/, 'no count is invented');

        // The other codes follow the same order: the most evidence first, the code nobody reported on last.
        const order = ['HALFOFF', 'TENOFF', 'FOUR', 'STALE', 'NONE'].map((c) => html.indexOf('>' + c + '<'));
        assert.ok(order.every((i) => i > 0), 'every code is on the page');
        assert.deepStrictEqual(order.slice().sort((a, b) => a - b), order, 'the codes are ordered by their evidence');

        // The head: the shop, its domain and one muted line.
        assert.match(html, /Every Plate/);
        assert.match(html, /everyplate\.com/);
        assert.match(html, /6 codes · 43 reports this week/, 'the counts of the shop');

        // Signed in, the report buttons are there, on the best code and on each other code, and post to the report route.
        const signedIn = (await t.get('/m/' + shop.slug, { as: alice })).text;
        assert.match(signedIn, /It worked/);
        assert.match(signedIn, /It didn't work/);
        assert.ok(signedIn.indexOf('<form method="post" action="/c/' + best + '/report"') > 0, 'the best code reports to the report route');
        assert.ok(signedIn.indexOf('<form method="post" action="/c/' + runnerUp + '/report"') > 0, 'another code reports to the report route');

        // Nothing on the page is called verified.
        assert.doesNotMatch(html, /verified/i, 'the page never says verified');
    });

    await check('signed out, the shop page offers sign-in to report, and sign-in comes back to the shop page', async () => {
        const shop = await t.merchant({ name: 'Signin Shop', host: 'signin-shop.com' });
        const first = await submitCode(t, alice, shop.slug, 'FIRST10', '10% off');
        const second = await submitCode(t, alice, shop.slug, 'SECOND5', '5% off');
        await report(t, first, 'worked', 1);
        const html = (await t.get('/m/' + shop.slug)).text;
        assert.ok(!html.includes('/c/' + first + '/report') && !html.includes('/c/' + second + '/report'), 'no report form for somebody not signed in');
        assert.doesNotMatch(html, /It didn't work/);
        const next = '/auth/login?next=' + encodeURIComponent('/m/' + shop.slug);
        const links = html.split('<a href="' + next + '">Sign in</a> to report whether it worked.').length - 1;
        assert.strictEqual(links, 2, 'the best code and the other code each offer sign-in, back to the shop page');
        assert.strictEqual((await t.get('/m/' + shop.slug, { as: alice })).status, 200, 'the page sign-in returns to answers');
    });

    await check('the last report is dated, and a code nobody reported on lately says so and sorts last', async () => {
        const shop = await t.merchant({ name: 'Late Shop', host: 'late-shop.com' });
        const stale = await submitCode(t, alice, shop.slug, 'OLDC', 'Old code');
        await report(t, stale, 'worked', 2);
        const never = await submitCode(t, alice, shop.slug, 'NOBODY', 'Never reported');
        assert.ok(never, 'a code nobody ever reported on');
        const before = (await t.get('/m/' + shop.slug)).text;
        assert.match(before, /Last report \d{4}-\d{2}-\d{2} around 12:00 UTC/, 'the last report date and hour');
        assert.doesNotMatch(before, /No reports in the last 30 days/);

        // 31 days later the report is outside the window: the code says so and sorts last.
        t.clock.advance(31 * 24 * 60 * 60 * 1000);
        const fresh = await submitCode(t, alice, shop.slug, 'NEWC', 'New code');
        await report(t, fresh, 'worked', 2);
        const after = (await t.get('/m/' + shop.slug)).text;
        assert.match(after, /No reports in the last 30 days/, 'the stale code says it has no recent reports');
        assert.ok(after.indexOf('>NEWC<') < after.indexOf('>NOBODY<'), 'a code with recent reports comes first');
        assert.ok(after.indexOf('>NOBODY<') < after.indexOf('>OLDC<'), 'the stale code sorts last');
    });

    await check('a code nobody reported on says "No reports yet", in the best card too', async () => {
        const shop = await t.merchant({ name: 'Quiet Shop', host: 'quiet-shop.com' });
        await submitCode(t, alice, shop.slug, 'QUIET10', '10% off');
        const page = await t.get('/m/' + shop.slug);
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /id="cpn-best-card"/);
        assert.match(page.text, /No reports yet/);
        assert.doesNotMatch(page.text, /Validity unknown/, 'no report is not an unknown verdict');
        assert.doesNotMatch(page.text, /No reports in the last 30 days/, 'never reported is not "none lately"');
        // UI note #57 (12-08): an unreported code is not called the best; it is the one to try first.
        assert.match(page.text, /<h2 class="cpn-best-label" id="cpn-best-h">Try this one first<\/h2>/);
        assert.doesNotMatch(page.text, /Best code right now/);
        await report(t, (await t.ctx.store.db.prepare('SELECT id FROM coupons WHERE code = ?').get('QUIET10')).id, 'worked', 1);
        assert.match((await t.get('/m/' + shop.slug)).text, /<h2 class="cpn-best-label" id="cpn-best-h">Best code right now<\/h2>/, 'once reported on, it is the best code');
    });

    await check('the best code says when it last worked ("3 days ago")', async () => {
        const shop = await t.merchant({ name: 'Worked Shop', host: 'worked-shop.com' });
        const code = await submitCode(t, alice, shop.slug, 'WORKED20', '20% off');
        await report(t, code, 'worked', 1);
        t.clock.advance(3 * 24 * 60 * 60 * 1000);
        const page = await t.get('/m/' + shop.slug);
        assert.match(page.text, /last worked 3 days ago/);
        assert.match(page.text, /Validity unknown \(1 report\)/, 'one report is still not a rate');
        assert.match(page.text, /Last report \d{4}-\d{2}-\d{2} around 12:00 UTC/, 'the exact last report stays too');
    });

    await check('a shop with no codes says so, and never reads "Codes 0"', async () => {
        const shop = await t.merchant({ name: 'Empty Shop', host: 'empty-shop.com' });
        const page = await t.get('/m/' + shop.slug);
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /No codes for empty-shop\.com right now/);
        assert.match(page.text, /Tell me when one appears/, 'the watch');
        assert.doesNotMatch(page.text, /Codes 0/);
        assert.doesNotMatch(page.text, /Codes \(0\)/);
        assert.doesNotMatch(page.text, /ovk-tab-n">0</, 'no tab counts nothing');
        // The watch is the existing coupon_watches flow: a signed-out visitor is sent to sign in first.
        assert.match(page.text, /\/auth\/login\?next=/, 'the watch asks a visitor to sign in');
        const member = t.network.addUser('watcher');
        const signed = await t.get('/m/' + shop.slug, { as: member });
        assert.ok(signed.text.indexOf('<form method="post" action="/m/' + shop.slug + '/watch"') > 0, 'the watch is a plain form to the watch route: slug=' + shop.slug + ' idx=' + signed.text.indexOf('/watch') + ' ctx=' + signed.text.slice(Math.max(0, signed.text.indexOf('/watch') - 200), signed.text.indexOf('/watch') + 200));
        assert.doesNotMatch(page.text, /verified/i);
    });

    await check('the report forms post and the page shows the report that followed', async () => {
        const shop = await t.merchant({ name: 'Reporting Shop', host: 'reporting-shop.com' });
        const code = await submitCode(t, alice, shop.slug, 'REPORT1', '10% off');
        const bob = t.network.addUser('bob');
        const r = await t.get('/c/' + code + '/report', { as: bob, form: { csrf: t.csrf(bob), outcome: 'worked', back: '/m/' + shop.slug } });
        assert.strictEqual(r.status, 303);
        assert.strictEqual(r.headers.get('location'), '/m/' + shop.slug + '?done=reported');
        const after = await t.get('/m/' + shop.slug + '?done=reported', { as: bob });
        assert.match(after.text, /your report was recorded/);
        assert.match(after.text, /Validity unknown \(1 report\)/, 'one report is not a rate yet');
        // A signed-out visitor cannot report: the form sends them to sign in.
        const anon = await t.get('/c/' + code + '/report', { form: { outcome: 'worked', back: '/m/' + shop.slug } });
        assert.strictEqual(anon.status, 303);
        assert.match(anon.headers.get('location'), /\/auth\/login/);
    });

    await check('the sticky bar and the tabs are there, and the About tab carries the quick facts', async () => {
        const shop = await t.merchant({ name: 'Facts Shop', host: 'facts-shop.com' });
        await submitCode(t, alice, shop.slug, 'FACTS20', '20% off', { expires: '2026-12-31', evidence_url: 'https://everyplate.com/offers' });
        const page = await t.get('/m/' + shop.slug);
        assert.match(page.text, /id="cpn-sticky"/, 'the slim bar');
        assert.match(page.text, /hidden/, 'the bar is hidden until the best code leaves the screen');
        assert.match(page.text, /IntersectionObserver/, 'the few lines that show it');
        assert.match(page.text, /Expires 31 Dec 2026, end of day UTC/, 'the expiry with its precision');
        const about = await t.get('/m/' + shop.slug + '?tab=about');
        assert.strictEqual(about.status, 200);
        assert.match(about.text, /Quick facts/);
        assert.match(about.text, /everyplate\.com/, 'the evidence URL');
        assert.match(about.text, /2026-12-31 \(end of that day in UTC/, 'the expiry in full');
        assert.doesNotMatch(about.text, /verified/i);
    });

    await check('product deals show twenty at a time, with a link to the next ones (Amazon had 200 on one page)', async () => {
        const shop = await t.merchant({ name: 'Deals Shop', host: 'deals-shop.com' });
        const people = Array.from({ length: 5 }, (_, i) => t.network.addUser('dealer-' + i));
        let n = 0;
        while (n < 25) {
            await submitCode(t, people[n % 5], shop.slug, 'DEAL' + String(n).padStart(3, '0'), 'Widget ' + n + ' for $' + (10 + n));
            n++;
        }
        const first = await t.get('/m/' + shop.slug + '?tab=deals');
        assert.strictEqual(first.status, 200);
        assert.match(first.text, /id="cpn-best-card"/, 'a shop with only product deals leads with its best one');
        assert.match(first.text, /IntersectionObserver/, 'and the slim bar follows it there too');
        assert.doesNotMatch(first.text, /Validity unknown/, 'an unreported deal says "No reports yet" too');
        assert.strictEqual((first.text.match(/One product/g) || []).length, 20, 'the first page shows twenty');
        assert.match(first.text, /1–20 of 25/, 'where this page is');
        assert.match(first.text, /href="\/m\/[^"]+\?tab=deals&amp;page=2" rel="next">Next 5</, 'and a link to the rest');
        const landing = await t.get('/m/' + shop.slug);
        assert.match(landing.text, /aria-current="page"><span>Product deals/, 'the store opens on Product deals');
        assert.match(landing.text, /id="cpn-best-card"/, 'and the best code is still first');
        const rest = await t.get('/m/' + shop.slug + '?tab=deals&page=2');
        assert.strictEqual((rest.text.match(/One product/g) || []).length, 5, 'the link shows the rest');
        assert.match(rest.text, /21–25 of 25/);
        assert.doesNotMatch(rest.text, /rel="next"/, 'with nothing left to show, no next link');
        assert.match(rest.text, /href="\/m\/[^"]+\?tab=deals" rel="prev">Previous 20</, 'and a way back');
        const silly = await t.get('/m/' + shop.slug + '?tab=deals&page=-4');
        assert.strictEqual((silly.text.match(/One product/g) || []).length, 20, 'a nonsense count falls back to a page');
    });

    await check('a shop with more than 200 product deals counts them all and reaches the last one', async () => {
        // The store page read a shop's first 200 codes and nothing more: the 201st was on no page, and the counts stopped at 200.
        const shop = await t.merchant({ name: 'Big Shop', host: 'big-shop.com' });
        const m = await t.ctx.store.db.prepare('SELECT id FROM coupon_merchants WHERE slug = ?').get(shop.slug);
        const at = t.ctx.store.now() - 1000000;
        for (let i = 0; i < 230; i++) {
            await t.ctx.store.db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, origin, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'staff', ?, ?)`).run('cpn_big' + String(i).padStart(3, '0'), m.id, 'BIG' + i, 'BIG' + i, 'Lamp ' + i + ' for $' + (20 + i), at - i, at - i);
        }
        const first = await t.get('/m/' + shop.slug + '?tab=deals');
        assert.strictEqual(first.status, 200);
        assert.match(first.text, /230 codes/, 'the head counts every code');
        assert.match(first.text, /1–20 of 230/, 'and the pages count every product deal');
        const last = await t.get('/m/' + shop.slug + '?tab=deals&page=12');
        assert.match(last.text, /221–230 of 230/, 'the last page is there');
        assert.match(last.text, />BIG229</, 'with the oldest deal on it');
        assert.doesNotMatch(last.text, /id="cpn-best-card"/, 'the best code leads the first page only');
        const past = await t.get('/m/' + shop.slug + '?tab=deals&page=99');
        assert.match(past.text, /221–230 of 230/, 'a page past the end shows the last one');
    });

    await check('a code for the whole shop shows however many newer product deals the shop has', async () => {
        // The page read the shop's 200 newest codes and split them: with 230 newer product deals, its one code for
        // the whole shop was in none of them, and the page said "231 codes" over "No codes for wide-shop.com".
        const shop = await t.merchant({ name: 'Wide Shop', host: 'wide-shop.com' });
        const m = await t.ctx.store.db.prepare('SELECT id FROM coupon_merchants WHERE slug = ?').get(shop.slug);
        const at = t.ctx.store.now() - 1000000;
        const add = (id, code, title, created) => t.ctx.store.db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, origin, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'staff', ?, ?)`).run(id, m.id, code, code, title, created, created);
        await add('cpn_wideall', 'WIDE10', '10% off everything', at - 500000);
        for (let i = 0; i < 230; i++) await add('cpn_wide' + String(i).padStart(3, '0'), 'WD' + i, 'Chair ' + i + ' for $' + (40 + i), at - i);
        const page = await t.get('/m/' + shop.slug);
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /\b231 codes\b/, 'the head counts every code');
        assert.match(page.text, /aria-current="page"><span>Codes/, 'the store opens on Codes');
        assert.strictEqual(bestCardCode(page.text), 'WIDE10', 'and leads with its code for the whole shop');
        assert.doesNotMatch(page.text, /No codes for/, 'never "No codes" under "231 codes"');
        const deals = await t.get('/m/' + shop.slug + '?tab=deals&page=12');
        assert.match(deals.text, /221–230 of 230/, 'the product deals are all still reachable');
        assert.strictEqual((deals.text.match(/One product/g) || []).length, 10, 'ten product deals on the last page, the code for the whole shop not among them');
        const about = await t.get('/m/' + shop.slug + '?tab=about');
        assert.match(about.text, /<code>WIDE10<\/code> — 10% off everything/, 'the About tab has its facts');
    });

    await check('the store page chooses, reads, counts and labels its codes at one instant', async () => {
        // The page read its codes, its index of codes and the codes that ended at different moments, and read each
        // shown code back by id without the active rules: a code expiring while the page was being made could be
        // shown as active but not counted, or shown both as active and under Expired.
        const shop = await t.merchant({ name: 'Edge Shop', host: 'edge-shop.com' });
        const m = await t.ctx.store.db.prepare('SELECT id FROM coupon_merchants WHERE slug = ?').get(shop.slug);
        const start = t.ctx.store.now();
        const ends = start + 3600000;
        await t.ctx.store.db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, origin, expires_at, expires_precision, expiry_basis, created_at, updated_at)
            VALUES ('cpn_edge', ?, 'EDGE10', 'EDGE10', '10% off everything', 'staff', ?, 'instant', 'staff', ?, ?)`).run(m.id, ends, start - 2000, start - 2000);
        for (let i = 0; i < 2; i++) {
            await t.ctx.store.db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, origin, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'staff', ?, ?)`).run('cpn_edgemug' + i, m.id, 'MUG' + i, 'MUG' + i, 'Mug ' + i + ' for $' + (5 + i), start - 3000 - i, start - 3000 - i);
        }
        let sawActive = false, sawEnded = false;
        try {
            // The request starts 0 to 80 ms before the code's expiry, and the clock moves on with every read of it.
            for (let k = 0; k <= 80; k++) {
                t.clock.set(ends - k);
                t.clock.tick(true);
                const r = await t.get('/m/' + shop.slug + '?tab=codes&k=' + k);
                t.clock.tick(false);
                assert.strictEqual(r.status, 200);
                const shown = bestCardCode(r.text) === 'EDGE10';
                const counted = /\b3 codes\b/.test(r.text);
                const ended = r.text.includes('<code>EDGE10</code>');
                assert.strictEqual(counted, shown, `${k} ms before its expiry: the code is counted exactly when it is shown`);
                assert.strictEqual(ended, !shown, `${k} ms before its expiry: the code is either active or ended, never both or neither`);
                if (shown) sawActive = true; else sawEnded = true;
            }
        } finally { t.clock.tick(false); t.clock.set(start); }
        assert.ok(sawActive && sawEnded, 'the requests saw the code both before and after its expiry');
    });

    await t.close();
    done();
})();
