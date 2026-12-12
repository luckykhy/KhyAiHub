'use strict';

/**
 * landingPages.js — Per-agent/provider landing pages (magpie docs parity).
 *
 * One searchable page per agent/provider so long-tail queries land on Khyaihub.
 */

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function pageFor(entry) {
  const e = entry || {};
  const kind = e.kind || 'agent';
  const name = e.name || '';
  const slug = slugify(name);
  return {
    slug,
    kind,
    title: name + ' on Khyaihub',
    path: 'docs/' + slug + '.md',
    url: '/docs/' + slug + '.html',
  };
}

function listPages(entries) {
  return (entries || []).map(pageFor);
}

function pageMeta(entry) {
  const p = pageFor(entry);
  return {
    slug: p.slug,
    title: p.title,
    description: 'Use ' + (entry && entry.name) + ' with every model you pay for, through the Khyaihub gateway.',
  };
}

module.exports = { slugify, pageFor, listPages, pageMeta };
