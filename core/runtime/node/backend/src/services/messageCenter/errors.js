'use strict';

class MessageCenterError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'MessageCenterError';
    this.code = code;
    this.status = options.status || 500;
    this.details = options.details || null;
  }
}

function notFound(message = '资源不存在') {
  return new MessageCenterError('NOT_FOUND', message, { status: 404 });
}

function validation(message, details = null) {
  return new MessageCenterError('VALIDATION_ERROR', message, { status: 400, details });
}

function conflict(code, message, details = null) {
  return new MessageCenterError(code, message, { status: 409, details });
}

module.exports = {
  MessageCenterError,
  notFound,
  validation,
  conflict,
};
