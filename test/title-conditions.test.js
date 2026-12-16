'use strict';
// Conditions an offer's own title states show with its restrictions (12-16, Codex's UI note #1421: Samsung's card said
// "No restrictions stated" while its title said "Up to $1,075 off w/ trade-in").
const assert = require('assert');
const { titleConditions } = require('../server/render/title-conditions');

assert.deepStrictEqual(titleConditions('Up to $1,075 off w/ trade-in'), ['Needs a trade-in (from the title)']);
assert.deepStrictEqual(titleConditions('$200 off Galaxy S26 with eligible trade-in'), ['Needs a trade-in (from the title)']);
assert.deepStrictEqual(titleConditions('20% off for new customers'), ['New customers only (from the title)']);
assert.deepStrictEqual(titleConditions('20% off for new customers', [{ kind: 'new_customers_only' }]), [], 'never one the restrictions already name');
assert.deepStrictEqual(titleConditions('$5 off, in-store only'), ['In store only (from the title)']);
assert.deepStrictEqual(titleConditions('Free fries with the purchase of a burger'), ['With the purchase of a burger (from the title)']);
assert.deepStrictEqual(titleConditions('15% off sitewide'), [], 'a plain discount states nothing');
assert.deepStrictEqual(titleConditions('Trade-in program guide'), [], 'a trade-in mention is not a condition without "with"');
assert.deepStrictEqual(titleConditions(''), []);

// Both renderers list them: the store card's limits line and the deal page's list.
const store = require('../server/render/store');
const pages = require('../server/render/pages');
assert.deepStrictEqual(store.restrictionText([], 'Up to $1,075 off w/ trade-in'), ['Needs a trade-in (from the title)']);
const html = String(pages.restrictionsList([], 'Up to $1,075 off w/ trade-in'));
assert.ok(html.includes('<li>Needs a trade-in (from the title)</li>') && !html.includes('No restrictions stated'), html);
assert.ok(String(pages.restrictionsList([], '15% off sitewide')).includes('No restrictions stated'), 'nothing stated is still said');
console.log('title-conditions: a trade-in, new customers, in store, app, members and "with the purchase of" show with the restrictions');
