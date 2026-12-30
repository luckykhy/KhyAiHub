'use strict';

/**
 * PC build worker for Mobile Studio (ADR-0006 / P3).
 *
 * Only Capacitor projects can be built by the existing `khy build android`
 * orchestrator (`core/runtime/substrate/platform/khy_platform/android_build.py`).
 * Command execution is injectable so tests can verify the frame contract
 * without installing JDK/SDK, and the real runner stays a thin spawn wrapper.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { MOBILE_PROJECT_FRAME_TYPES } = require('@khy/core/contracts');
const { assertPhoneWriteAllowed } = require('./mobileStudioSession');

class BuildError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BuildError';
    this.code = code;
  }
}

function isCapacitorProject(dir) {
  return ['capacitor.config.ts', 'capacitor.config.js', 'capacitor.config.json']
    .some((name) => fs.existsSync(path.join(dir, name)));
}

function buildAndroidCommand({ projectDir, outputDir, release = false, binary, env }) {
  const command = binary || process.env.KHY_BUILD_ANDROID_BIN || 'khy';
  const args = ['build', 'android', '--output', outputDir];
  if (release) args.push('--release');
  return {
    command,
    args,
    options: {
      cwd: projectDir,
      shell: process.platform === 'win32',
      env: {
        ...(env || process.env),
        KHY_ANDROID_PROJECT: projectDir,
      },
    },
  };
}

function findApk(outputDir) {
  if (!fs.existsSync(outputDir)) return null;
  const names = fs.readdirSync(outputDir).filter((name) => name.toLowerCase().endsWith('.apk'));
  names.sort();
  return names.length ? path.join(outputDir, names[0]) : null;
}

function defaultRunBuild({ projectDir, outputDir, release, onLog }) {
  return new Promise((resolve) => {
    const spec = buildAndroidCommand({ projectDir, outputDir, release });
    let child;
    try {
      child = spawn(spec.command, spec.args, spec.options);
    } catch (err) {
      resolve({ ok: false, message: `构建命令启动失败：${err && err.message ? err.message : err}` });
      return;
    }
    let tail = '';
    const collect = (buf) => {
      const text = buf.toString('utf8');
      tail = (tail + text).slice(-4000);
      if (typeof onLog === 'function') onLog(text);
    };
    if (child.stdout) child.stdout.on('data', collect);
    if (child.stderr) child.stderr.on('data', collect);
    child.on('error', (err) => {
      resolve({ ok: false, message: `构建命令启动失败：${err && err.message ? err.message : err}` });
    });
    child.on('close', (code) => {
      if (code !== 0) {
        resolve({ ok: false, message: `构建退出码 ${code}：${tail.trim().slice(-500)}` });
        return;
      }
      const apk = findApk(outputDir);
      if (!apk) {
        resolve({ ok: false, message: '构建完成但未找到 APK 产物' });
        return;
      }
      const bytes = fs.statSync(apk).size;
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(apk)).digest('hex');
      resolve({ ok: true, artifactPath: apk, bytes, sha256 });
    });
  });
}

function createMobileStudioBuildService(options = {}) {
  const host = options.host;
  const runBuild = typeof options.runBuild === 'function' ? options.runBuild : defaultRunBuild;
  const getSessionService = typeof options.getSessionService === 'function'
    ? options.getSessionService
    : () => options.sessionService || null;
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const active = new Set();
  let seq = 0;

  async function handleRequest(msg, context) {
    const projectId = String((msg && msg.project_id) || '').trim();
    assertPhoneWriteAllowed(getSessionService(), projectId);
    const projectDir = host.projectDir(projectId);
    if (!fs.existsSync(projectDir)) {
      throw new BuildError('PROJECT_NOT_FOUND', 'PC 上还没有此项目的镜像，请先同步');
    }
    const kind = String((msg && msg.kind) || 'capacitor');
    if (kind !== 'capacitor') {
      throw new BuildError('BUILD_DISABLED', 'PC 构建只支持 Capacitor 工程；普通 Web 项目请先物化 Capacitor 壳');
    }
    if (!isCapacitorProject(projectDir)) {
      throw new BuildError('BUILD_DISABLED', '当前项目镜像不是 Capacitor 工程，无法调用 khy build android');
    }
    if (active.has(projectId)) {
      throw new BuildError('INVALID_STATE', '该项目已有构建任务在进行');
    }
    const jobId = `build_${clock()}_${++seq}`;
    const buildsRoot = path.resolve(host.projectsRoot, '..', 'builds', projectId, jobId);
    fs.mkdirSync(buildsRoot, { recursive: true });
    active.add(projectId);
    try {
      if (context && typeof context.send === 'function') {
        context.send({
          type: MOBILE_PROJECT_FRAME_TYPES.DEV_BUILD_EVENT,
          job_id: jobId,
          state: 'running',
          message: '已启动 PC 构建',
        });
      }
      const result = await runBuild({
        projectId,
        projectDir,
        outputDir: buildsRoot,
        kind,
        release: Boolean(msg && msg.options && msg.options.release),
        entries: msg && msg.entries,
      });
      if (context && typeof context.send === 'function') {
        context.send({
          type: MOBILE_PROJECT_FRAME_TYPES.DEV_BUILD_EVENT,
          job_id: jobId,
          state: result && result.ok ? 'done' : 'failed',
          message: result && result.message ? String(result.message).slice(0, 500) : '',
        });
      }
      let transferPath = null;
      if (result && result.ok && typeof options.deliverArtifact === 'function') {
        try {
          const delivered = await options.deliverArtifact({
            context,
            projectId,
            jobId,
            artifactPath: result.artifactPath,
            result,
          });
          transferPath = typeof delivered === 'string'
            ? delivered
            : (delivered && delivered.transferPath) || null;
        } catch (err) {
          return {
            type: MOBILE_PROJECT_FRAME_TYPES.DEV_BUILD_RESULT,
            job_id: jobId,
            ok: false,
            sha256: result.sha256,
            bytes: result.bytes,
            message: `APK 已构建但回传失败：${(err && err.message) || err}`,
            reply_to: msg && msg.msg_id ? String(msg.msg_id) : undefined,
          };
        }
      }
      return {
        type: MOBILE_PROJECT_FRAME_TYPES.DEV_BUILD_RESULT,
        job_id: jobId,
        ok: Boolean(result && result.ok),
        artifact_path: result && result.artifactPath ? result.artifactPath : undefined,
        transfer_path: transferPath || undefined,
        sha256: result && result.sha256 ? result.sha256 : undefined,
        bytes: result && Number.isFinite(result.bytes) ? result.bytes : undefined,
        package: result && result.package ? result.package : undefined,
        message: result && result.message ? String(result.message).slice(0, 500) : undefined,
        reply_to: msg && msg.msg_id ? String(msg.msg_id) : undefined,
      };
    } finally {
      active.delete(projectId);
    }
  }

  return { handleRequest };
}

function installMobileStudioBuildHandlers(router, options = {}) {
  const host = options.host;
  const service = createMobileStudioBuildService({ ...options, host });
  const errorFrame = options.errorFrame || router.errorFrame;
  const handler = (context, msg) => {
    Promise.resolve(service.handleRequest(msg, context))
      .then((frame) => {
        if (typeof context.send === 'function') context.send(frame);
      })
      .catch((err) => {
        if (typeof context.send !== 'function') return;
        context.send(errorFrame(msg, (err && err.code) || 'INTERNAL', (err && err.message) || '构建失败'));
      });
  };
  const type = MOBILE_PROJECT_FRAME_TYPES.DEV_BUILD_REQUEST;
  router.registerHandler(type, handler);
  return {
    service,
    unregister() {
      router.unregisterHandler(type);
    },
  };
}

module.exports = {
  BuildError,
  isCapacitorProject,
  buildAndroidCommand,
  findApk,
  defaultRunBuild,
  createMobileStudioBuildService,
  installMobileStudioBuildHandlers,
};
