'use strict';

class DataRepository {
  resolve(_logicalName, ..._segments) {
    throw new Error('Not implemented');
  }
  exists(_logicalName, ..._segments) {
    throw new Error('Not implemented');
  }
  readJson(_logicalName, ..._segments) {
    throw new Error('Not implemented');
  }
  writeJsonAtomic(_logicalName, _value, ..._segments) {
    throw new Error('Not implemented');
  }
  readBuffer(_logicalName, ..._segments) {
    throw new Error('Not implemented');
  }
  writeBufferAtomic(_logicalName, _buf, ..._segments) {
    throw new Error('Not implemented');
  }
  list(_logicalName, ..._segments) {
    throw new Error('Not implemented');
  }
  remove(_logicalName, ..._segments) {
    throw new Error('Not implemented');
  }
}

module.exports = { DataRepository };
