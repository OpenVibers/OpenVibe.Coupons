'use strict';

/**
 * The Glossary page (plan-link-graph-1218 piece 7): the OpenVibe terms whose official page lives on
 * OpenVibe.Coupons, from the network registry, with DefinedTerm structured data. Server-rendered and
 * readable without JavaScript.
 */
const ssr = require('openvibe-publishing/ssr');

const { html: h } = ssr;

const DESCRIPTION = 'OpenVibe.Coupons glossary: the OpenVibe sites, tools and coupon terms whose official page lives on OpenVibe.Coupons, each with a plain summary and its registry page.';

function listOf(terms) {
    return Array.isArray(terms) ? terms.filter((t) => t && t.id && t.label && t.url) : [];
}

function glossary({ terms = [], registryVersion = null } = {}) {
    const list = listOf(terms);
    const items = list.map((t) => h`<div class="cpn-glossary-term"><dt><a href="${t.url}" rel="noopener">${t.label}</a></dt><dd>${t.summary}</dd></div>`);
    const body = h`<h1>OpenVibe.Coupons glossary</h1>
<p class="lede">The OpenVibe terms whose official page lives on OpenVibe.Coupons, straight from the network term registry: each with a plain summary and the page it names.</p>
<section aria-labelledby="cpn-glossary-h"><h2 id="cpn-glossary-h">Terms on OpenVibe.Coupons</h2>
${list.length ? h`<dl class="cpn-glossary">${items}</dl>` : h`<p class="lede">The glossary is being rebuilt from the OpenVibe term registry. Try again in a few minutes.</p>`}
<p class="meta">Also as JSON at <a href="/api/glossary"><code>/api/glossary</code></a>${registryVersion ? h` · registry version ${registryVersion}` : ``} · every OpenVibe site is listed at <a href="https://openvibe.network/glossary" rel="noopener">openvibe.network/glossary</a>.</p></section>`;
    return body;
}

function jsonLd({ terms = [], baseUrl = 'https://openvibe.coupons' } = {}) {
    const site = String(baseUrl || 'https://openvibe.coupons').replace(/\/+$/, '');
    const list = listOf(terms);
    return [{
        '@context': 'https://schema.org',
        '@type': 'DefinedTermSet',
        '@id': `${site}/glossary#termset`,
        name: 'OpenVibe.Coupons glossary',
        url: `${site}/glossary`,
        description: DESCRIPTION,
        ...(list.length ? {
            hasDefinedTerm: list.map((t) => ({
                '@type': 'DefinedTerm',
                '@id': `${site}/glossary#${encodeURIComponent(t.id)}`,
                name: t.label,
                description: t.summary,
                url: t.url,
                ...(t.sameAs ? { sameAs: t.sameAs } : {}),
            })),
        } : {}),
    }];
}

module.exports = { glossary, jsonLd, DESCRIPTION };
