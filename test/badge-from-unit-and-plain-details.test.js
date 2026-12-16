'use strict';
// Two Coupons notes (12-16, Codex's UI notes):
//   #1479  Great Wolf's "Great Wolf Week Deals for From $29 per person" was headlined "$29": a starting price keeps its
//          From and the unit it is priced by ("From $29/person");
//   #1478  WINHOLIDAY26's details showed the feed's "Suggested Promotional Copy:" and one long run of sales copy: the
//          label goes, and the text is split two sentences a paragraph.
const assert = require('assert');
const pages = require('../server/render/pages');
const v = (title, description = '') => ({ title, description });
assert.strictEqual(pages.headline(v('Great Wolf Lodge Great Wolf Week Deals for From $29 per person')), 'From $29/person');
assert.strictEqual(pages.headline(v('Hotel stays for as low as $89/night')), 'From $89/night');
assert.strictEqual(pages.headline(v('Windows 11 Pro for $8.99')), '$8.99', 'a plain product price stays plain');
assert.strictEqual(pages.headline(v('Up to 60% off + extra 25% off')), 'Up to 60% off', 'rates as before');
const paras = pages.descriptionParas('Suggested Promotional Copy: Upgrade your PC with Windows 11 Pro for just $8.99. That\'s 64% off the regular $25. Delivery is instant by email. One license for one PC.');
assert.deepStrictEqual(paras, ['Upgrade your PC with Windows 11 Pro for just $8.99. That\'s 64% off the regular $25.', 'Delivery is instant by email. One license for one PC.']);
assert.deepStrictEqual(pages.descriptionParas(''), []);
assert.deepStrictEqual(pages.descriptionParas('Save on shoes'), ['Save on shoes'], 'no full stop: one paragraph');
const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'render', 'pages.js'), 'utf8');
assert.ok(src.includes('${descriptionParas(v.description).map((para) => h`<p>${para}</p>`)}'), 'the details use the paragraphs');
console.log('badge-from-unit-and-plain-details: From and the unit kept; feed labels gone, copy in paragraphs');
