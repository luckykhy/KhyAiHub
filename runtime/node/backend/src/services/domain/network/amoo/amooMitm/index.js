'use strict';

const { DEFAULTS, resolveAmooMitmConfig } = require('./amooMitmConfig');
const { validateRelayRequest, isAllowedHost, isPublicAddress, createPublicLookup } = require('./amooMitmPolicy');
const { createAmooMitmServer, defaultForward } = require('./amooMitmServer');

module.exports = {
  DEFAULTS,
  resolveAmooMitmConfig,
  validateRelayRequest,
  isAllowedHost,
  isPublicAddress,
  createPublicLookup,
  createAmooMitmServer,
  defaultForward,
};
