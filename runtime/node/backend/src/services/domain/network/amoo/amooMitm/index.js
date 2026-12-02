'use strict';

const { DEFAULTS, resolveAmooMitmConfig } = require('./amooMitmConfig');
const { validateRelayRequest, isAllowedHost } = require('./amooMitmPolicy');
const { createAmooMitmServer, defaultForward } = require('./amooMitmServer');

module.exports = {
  DEFAULTS,
  resolveAmooMitmConfig,
  validateRelayRequest,
  isAllowedHost,
  createAmooMitmServer,
  defaultForward,
};
