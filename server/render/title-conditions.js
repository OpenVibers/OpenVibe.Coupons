'use strict';
/**
 * Conditions an offer states in its own words, shown with its stored restrictions: its title (12-16, Codex's UI note
 * #1421: Samsung's card said "No restrictions stated" while its title said "w/ trade-in") and its description (UI note
 * #1427: Macy's "$20 off $100" app code, "download the Macy's app … Some exclusions may apply", said none). Only plain,
 * common conditions, each said once, never one the stored restrictions already name, each marked where it was read.
 */
const RULES = [
    { re: /\b(?:w\/|with)\s+(?:a\s+|an\s+|your\s+|eligible\s+|qualifying\s+)*trade[- ]?in\b/i, text: 'Needs a trade-in', key: /trade[- ]?in/i },
    { re: /\bnew\s+(?:customers?|members?|users?|subscribers?|accounts?)\b/i, text: 'New customers only', key: /new\s+(?:customer|member|user|subscriber|account)/i, kind: 'new_customers_only' },
    { re: /\bin[- ]store\s+only\b/i, text: 'In store only', key: /in[- ]store/i },
    { re: /\b(?:in[- ]app|app[- ]exclusive|app\s+only)\b|\b(?:on|in|via|through)\s+the\s+(?:[\w'’]+\s+)?app\b|\b(?:download|use)\s+the\s+(?:[\w'’]+\s+)?app\b/i, text: 'In the app only', key: /\bapp\b/i },
    { re: /\b(?:members?|membership)\s+(?:only|required)\b|\bfor\s+members\b/i, text: 'Members only', key: /member/i },
    { re: /\b(?:some\s+)?exclusions\s+(?:may\s+)?apply\b/i, text: 'Exclusions apply', key: /exclusion/i },
];

const MONEY = String.raw`\$\s?(\d[\d,]*(?:\.\d{2})?)`;
// A minimum spend: "$20 off $100", "15% off $199+", "$20 off a $100 purchase", "minimum purchase of $99", "$99 minimum", "orders of $75 or
// more". An amount about shipping ("free shipping on orders over $39") is not the offer's minimum.
const MINIMUM = [
    new RegExp(String.raw`(?:\$\s?\d[\d,]*(?:\.\d{2})?|\d{1,2}%)\s+off\s+(?:a\s+|an\s+|your\s+)?(?:purchase\s+of\s+|order\s+of\s+)?\$\s?(\d[\d,]*(?:\.\d{2})?)`, 'i'),
    new RegExp(String.raw`\b(?:minimum|min\.?)\s+(?:purchase|order|spend)\s+(?:of\s+)?${MONEY}`, 'i'),
    new RegExp(String.raw`${MONEY}\+?\s+(?:minimum|min\.?)\b`, 'i'),
    new RegExp(String.raw`\b(?:on\s+)?(?:orders?|purchases?)\s+(?:of\s+)?${MONEY}\+?\s+or\s+more\b`, 'i'),
];
function minimumOf(text) {
    for (const re of MINIMUM) {
        const m = re.exec(text);
        if (!m) continue;
        if (/shipping/i.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
        return m[m.length - 1];   // the minimum is each pattern's last group
    }
    return null;
}

function read(text, said, kinds, where, seen) {
    const t = String(text || '');
    if (!t) return [];
    const out = [];
    for (const r of RULES) {
        if (seen.has(r.text) || !r.re.test(t)) continue;
        if ((r.kind && kinds.has(r.kind)) || r.key.test(said)) continue;
        seen.add(r.text);
        out.push(`${r.text} (${where})`);
    }
    if (!seen.has('min') && !kinds.has('min_spend') && !/minimum/i.test(said)) {
        const min = minimumOf(t);
        if (min) { seen.add('min'); out.push(`Minimum spend $${min} (${where})`); }
    }
    // "with the purchase of …": what must be bought, in the offer's own words.
    const buy = /\bwith\s+(?:the\s+)?purchase\s+of\s+([^,;.()]{3,40})/i.exec(t);
    if (buy && !seen.has('buy') && !/purchase/i.test(said)) { seen.add('buy'); out.push(`With the purchase of ${buy[1].trim()} (${where})`); }
    return out;
}

/** The conditions the title (then the description) states that the restrictions do not already:
 *  ['Needs a trade-in (from the title)', 'Exclusions apply (from its details)', …]. */
function titleConditions(title, restrictions = [], description = '') {
    const said = (restrictions || []).map((r) => `${r.kind || ''} ${r.value || ''}`).join(' ');
    const kinds = new Set((restrictions || []).map((r) => r.kind));
    const seen = new Set();
    return read(title, said, kinds, 'from the title', seen).concat(read(description, said, kinds, 'from its details', seen));
}

module.exports = { titleConditions, minimumOf };
