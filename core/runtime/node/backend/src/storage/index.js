'use strict';

const { DataRepository } = require('./DataRepository');
const { FileSystemRepository, createRepository } = require('./FileSystemRepository');
const { DATA_PATHS } = require('./logicalPaths');

module.exports = { DataRepository, FileSystemRepository, createRepository, DATA_PATHS };
