'use strict';

const { isProfileRequest } = require('../familyRequestContext');

const _list = (value) => (Array.isArray(value)
  ? value.map((item) => String(item || '').trim()).filter(Boolean)
  : []);
const _bare = (model) => String(model || '').replace(/^api[:/]/i, '').split(/[:/]/).slice(1).join(':');

function allowsModel(model, options = {}) {
  const profile = options.profile;
  if (!isProfileRequest(options) || !profile) return true;
  const models = _list(profile.models);
  if (models.length === 0) return true;
  const raw = String(model || options.model || '').trim();
  const bare = _bare(raw);
  return models.some((allowed) => allowed === raw || allowed === bare);
}

function allowsAdapter(key, options = {}) {
  const profile = options.profile;
  if (!isProfileRequest(options) || !profile) return true;
  const adapters = _list(profile.adapters);
  return adapters.length === 0 || adapters.includes(key);
}

function allowsProvider(provider, options = {}) {
  const profile = options.profile;
  if (!isProfileRequest(options) || !profile) return true;
  const providers = _list(profile.providers);
  return providers.length === 0 || providers.includes(String(provider || '').toLowerCase());
}

/** All reordering/promotion paths must converge on this allow-list. */
function filterAdapters(adapters, options = {}) {
  if (!isProfileRequest(options) || !options.profile) return adapters;
  return adapters.filter((entry) => allowsAdapter(entry && entry.key, options));
}

function filterPoolProviders(providers, options = {}) {
  if (!isProfileRequest(options) || !options.profile) return providers;
  return providers.filter((provider) =>
    allowsProvider(provider, options) &&
    (!String(options.model || '').trim() || allowsModel(`api:${provider}:${_bare(options.model)}`, options))
  );
}

module.exports = {
  allowsModel,
  allowsAdapter,
  allowsProvider,
  filterAdapters,
  filterPoolProviders,
};
