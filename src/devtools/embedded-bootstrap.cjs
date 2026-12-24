'use strict';

const handlers = require('./embedded-handlers.cjs');
const { startDispatcher } = require('./dispatcher.cjs');

let current;
exports.install = function install(global) {
  if (global.__RNBoxDevTools || current) return;
  current = handlers(global, 'RNBOX_EMBEDDED_LOCATIONS_V6');
};

exports.start = function start(global, bridge, projectId) {
  current?.installNetwork();
  if (!current || !bridge || global.__RNBoxEmbeddedStarted) return;
  global.__RNBoxEmbeddedStarted = true;
  try {
    startDispatcher(bridge, current, projectId);
  } catch {
    current.disconnect();
  }
};
