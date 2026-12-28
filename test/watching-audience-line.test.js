'use strict';
// The owner's description and badge use the same display audience; this is only rendering,
// not a change to which list can be opened. All names and ids here are dummy markup inputs.
const assert = require('node:assert/strict');
const { watching } = require('../server/render/pages');
const fixture = { merchants: [{ slug: 'sample-shop', name: 'Sample shop' }], shareId: 'sample-list' };
const notification = 'When a new code for one of these shops is listed, you get a notification in your OpenVibe inbox';
const cases = [
    ['private', 'Only me', 'Private to you.'],
    ['link', 'Anyone with the link', 'Anyone with the link can see this list.'],
    ['people', 'Specific people', 'Specific people can see this list.'],
    ['public', 'Everyone', 'Everyone can see this list.'],
    ['unknown', 'Only me', 'Private to you.'],
    [null, 'Only me', 'Private to you.'],
    [undefined, 'Only me', 'Private to you.'],
];
for (const [audience, badge, sentence] of cases) {
    const html = String(watching({ ...fixture, audience }));
    assert.ok(html.includes(`<span class="badge">${badge}</span> · ${sentence} ${notification}`), `audience ${audience}: badge and sentence must agree`);
    assert.equal(html.includes('Private to you.'), sentence === 'Private to you.', `audience ${audience}: no contradictory private label`);
    assert.ok(html.includes('Sample shop') && html.includes('Who can open your list'));
}
const shared = String(watching({ ...fixture, mine: false, audience: 'link' }));
assert.ok(shared.includes('<span class="badge">Anyone with the link</span> · you are reading a shared list'));
assert.ok(shared.includes('the list&#39;s owner gets a notification') || shared.includes("the list's owner gets a notification"));
assert.ok(!shared.includes('Private to you.') && !shared.includes('Who can open your list'));
console.log('watching-audience-line: seven owner display states and the shared-reader wording agree');
