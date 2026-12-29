'use strict';

/**
 * dualBrain/index.js — 双脑编排门面（4 向插话分流 + 任务胶囊 + worker 派发）。
 */

module.exports = {
  interjectionRouter: require('./interjectionRouter'),
  taskCapsule: require('./taskCapsule'),
  hiddenRoutingAnchor: require('./hiddenRoutingAnchor'),
  workerDispatch: require('./workerDispatch'),
};
