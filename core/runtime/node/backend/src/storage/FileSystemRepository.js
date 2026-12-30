'use strict';

const fs = require('fs');
const path = require('path');

const { DataRepository } = require('./DataRepository');

class FileSystemRepository extends DataRepository {
  constructor(dataPaths) {
    super();
    this.paths = dataPaths;
  }

  resolve(logicalName, ...segments) {
    const target = this.paths.resolve(logicalName, ...segments);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  }

  exists(logicalName, ...segments) {
    return fs.existsSync(this.paths.resolve(logicalName, ...segments));
  }

  readJson(logicalName, ...segments) {
    return JSON.parse(fs.readFileSync(this.resolve(logicalName, ...segments), 'utf8'));
  }

  writeJsonAtomic(logicalName, value, ...segments) {
    return this.writeBufferAtomic(
      logicalName,
      Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8'),
      ...segments
    );
  }

  readBuffer(logicalName, ...segments) {
    return fs.readFileSync(this.resolve(logicalName, ...segments));
  }

  writeBufferAtomic(logicalName, buf, ...segments) {
    const target = this.resolve(logicalName, ...segments);
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* 探针未落盘或已被清理 */
      }
      throw e;
    }
    return target;
  }

  list(logicalName, ...segments) {
    const dir = this.paths.resolve(logicalName, ...segments);
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  }

  remove(logicalName, ...segments) {
    fs.rmSync(this.resolve(logicalName, ...segments), { recursive: true, force: true });
  }
}

function createRepository() {
  const { createDataPaths, readConfig } = require('../bootstrap/dataPaths');
  const paths = createDataPaths(readConfig());
  paths.init();
  return new FileSystemRepository(paths);
}

module.exports = { FileSystemRepository, createRepository };
