'use strict';

const { EventEmitter } = require('events');

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

function publish(event) {
  if (!event) return;
  emitter.emit('event', event);
}

function subscribe(listener) {
  if (typeof listener !== 'function') return () => {};
  emitter.on('event', listener);
  return () => emitter.off('event', listener);
}

function _resetForTest() {
  emitter.removeAllListeners('event');
}

module.exports = {
  publish,
  subscribe,
  _resetForTest,
};
