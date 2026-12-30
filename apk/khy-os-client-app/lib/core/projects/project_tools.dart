import 'dart:convert';
import 'dart:io';

import '../services/device_control.dart';
import '../tools/tool_engine.dart';
import 'project_build_client.dart';
import 'project_contract.dart';
import 'project_preview.dart';
import 'project_scope.dart';
import 'project_store.dart';
import 'project_sync_client.dart';

/// Registers project-scoped tools on the existing ToolEngine. When no project
/// is active the file tools refuse instead of guessing a root.
List<ToolDef> createProjectTools({ProjectStore? store}) {
  Future<ProjectStore> resolveStore() async =>
      store ?? await ProjectStore.defaultStore();

  ProjectInfo? active() => ProjectScope.current;

  ToolResult noProject() => ToolResult.fail('请先打开一个项目（project_open 或项目工作台）');

  Map<String, Object?> decodeObject(Object? raw, String field) {
    if (raw == null) return const <String, Object?>{};
    Object? decoded = raw;
    if (raw is String) {
      try {
        decoded = jsonDecode(raw);
      } catch (_) {
        throw ProjectException('invalid_args', '$field 不是合法 JSON');
      }
    }
    if (decoded is! Map) {
      throw ProjectException('invalid_args', '$field 必须是对象');
    }
    return decoded.map((key, value) => MapEntry('$key', value));
  }

  return [
    ToolDef(
      name: 'project_list',
      description: '列出手机本机项目工作台里的项目（id、名称、更新时间）。',
      inputSchema: const <String, dynamic>{'type': 'object', 'properties': {}},
      execute: (args) async {
        try {
          final s = await resolveStore();
          final projects = await s.listProjects();
          if (projects.isEmpty) return ToolResult.ok('还没有项目');
          final lines = projects
              .map((p) => '- ${p.id} | ${p.name} | ${p.kind}')
              .join('\n');
          return ToolResult.ok(
            '共 ${projects.length} 个项目：\n$lines',
            metadata: <String, dynamic>{
              'count': projects.length,
              'projects': projects
                  .map((p) => <String, dynamic>{'id': p.id, 'name': p.name})
                  .toList(growable: false),
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('列出项目失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_create',
      description: '创建一个手机本机 Web 项目并设为当前项目。参数 name（项目名）、template（可选，默认 blank）。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'name': <String, dynamic>{'type': 'string', 'description': '项目名称'},
          'template': <String, dynamic>{'type': 'string', 'description': '模板，默认 blank'},
        },
        'required': <String>['name'],
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        try {
          final s = await resolveStore();
          final name = (args['name'] ?? '').toString();
          final template = (args['template'] ?? 'blank').toString();
          final info = await s.createProject(name: name, template: template);
          ProjectScope.select(info);
          return ToolResult.ok(
            '已创建项目「${info.name}」（id=${info.id}），已设为当前项目。入口：${info.entry}',
            metadata: <String, dynamic>{
              'project_id': info.id,
              'root': info.rootPath,
              'entry': info.entry,
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('创建项目失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_open',
      description: '打开一个已有项目并设为当前项目。参数 project_id。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'project_id': <String, dynamic>{'type': 'string', 'description': '项目 ID'},
        },
        'required': <String>['project_id'],
      },
      execute: (args) async {
        try {
          final s = await resolveStore();
          final id = (args['project_id'] ?? '').toString().trim();
          final info = await s.requireProject(id);
          ProjectScope.select(info);
          return ToolResult.ok(
            '已打开项目「${info.name}」（id=${info.id}），入口：${info.entry}',
            metadata: <String, dynamic>{'project_id': info.id, 'root': info.rootPath},
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('打开项目失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_list_files',
      description: '列出当前项目的文件（相对路径与大小）。',
      inputSchema: const <String, dynamic>{'type': 'object', 'properties': {}},
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        try {
          final s = await resolveStore();
          final files = await s.listFiles(info.id);
          if (files.isEmpty) return ToolResult.ok('项目为空');
          final lines = files.map((f) => '- ${f.path} (${f.size} B)').join('\n');
          return ToolResult.ok(
            '项目「${info.name}」共 ${files.length} 个文件：\n$lines',
            metadata: <String, dynamic>{
              'count': files.length,
              'files': files.map((f) => f.path).toList(growable: false),
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('列出项目文件失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_read_file',
      description: '读取当前项目内的文本文件。参数 path（项目内相对路径）。返回内容与 sha256。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'path': <String, dynamic>{'type': 'string', 'description': '项目内相对路径'},
        },
        'required': <String>['path'],
      },
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        final path = (args['path'] ?? '').toString();
        if (path.trim().isEmpty) return ToolResult.fail('请提供文件路径');
        try {
          final s = await resolveStore();
          final result = await s.readTextFile(info.id, path);
          return ToolResult.ok(
            result.content,
            metadata: <String, dynamic>{
              'path': path,
              'sha256': result.sha256,
              'size': result.size,
              'truncated': result.truncated,
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('读取项目文件失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_write_file',
      description: '覆盖写入当前项目内的文本文件（写前自动快照）。参数 path、content，可选 expected_sha256 防止覆盖并发修改。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'path': <String, dynamic>{'type': 'string', 'description': '项目内相对路径'},
          'content': <String, dynamic>{'type': 'string', 'description': '完整新内容'},
          'expected_sha256': <String, dynamic>{'type': 'string', 'description': '可选：读取时的 sha256'},
        },
        'required': <String>['path', 'content'],
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        final path = (args['path'] ?? '').toString();
        final content = args['content'] ?? '';
        if (path.trim().isEmpty) return ToolResult.fail('请提供文件路径');
        if (content is! String) return ToolResult.fail('content 必须是文本');
        try {
          final s = await resolveStore();
          final snap = await s.snapshot(info.id, reason: 'before_write');
          final sha = await s.writeTextFile(
            info.id,
            path,
            content,
            expectedSha256: args['expected_sha256']?.toString(),
          );
          return ToolResult.ok(
            '已写入 $path（${content.length} 字符，sha256=$sha）',
            metadata: <String, dynamic>{
              'path': path,
              'sha256': sha,
              'snapshot_id': snap.id,
              'before': '',
              'after': content,
              'filePath': path,
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('写入项目文件失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_edit_file',
      description: '在当前项目内做精确字符串替换（写前自动快照）。参数 path、old_text、new_text，可选 replace_all 与 expected_sha256。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'path': <String, dynamic>{'type': 'string', 'description': '项目内相对路径'},
          'old_text': <String, dynamic>{'type': 'string', 'description': '要查找的原文'},
          'new_text': <String, dynamic>{'type': 'string', 'description': '替换后的文本'},
          'replace_all': <String, dynamic>{'type': 'boolean', 'description': '是否替换所有出现'},
          'expected_sha256': <String, dynamic>{'type': 'string', 'description': '可选：读取时的 sha256'},
        },
        'required': <String>['path', 'old_text', 'new_text'],
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        final path = (args['path'] ?? '').toString();
        final oldText = (args['old_text'] ?? '').toString();
        final newText = (args['new_text'] ?? '').toString();
        if (path.trim().isEmpty) return ToolResult.fail('请提供文件路径');
        try {
          final s = await resolveStore();
          final snap = await s.snapshot(info.id, reason: 'before_edit');
          await s.editTextFile(
            info.id,
            path,
            oldText,
            newText,
            replaceAll: args['replace_all'] == true,
            expectedSha256: args['expected_sha256']?.toString(),
          );
          return ToolResult.ok(
            '已编辑 $path',
            metadata: <String, dynamic>{'path': path, 'snapshot_id': snap.id},
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('编辑项目文件失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_apply_edits',
      description:
          '批量原子编辑当前项目：严格 JSON 对象 files（路径→新内容，null 表示删除），可选 base（路径→期望 sha256，null 表示期望不存在）。先快照，校验失败整批不写入。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'summary': <String, dynamic>{'type': 'string', 'description': '变更摘要'},
          'files': <String, dynamic>{'type': 'object', 'description': '路径到新内容的映射，删除用 null'},
          'base': <String, dynamic>{'type': 'object', 'description': '可选：基线哈希映射'},
        },
        'required': <String>['files'],
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        try {
          final s = await resolveStore();
          final files = decodeObject(args['files'], 'files');
          final baseRaw = args['base'];
          final base = baseRaw == null
              ? null
              : decodeObject(baseRaw, 'base');
          final result = await s.applyEdits(
            info.id,
            summary: (args['summary'] ?? 'apply edits').toString(),
            files: files,
            base: base,
          );
          if (result.changed.isEmpty) {
            return ToolResult.ok('没有文件发生变化', metadata: <String, dynamic>{
              'changed': const <String>[],
            });
          }
          return ToolResult.ok(
            '已应用 ${result.changed.length} 个文件变更：${result.changed.join('、')}（快照 ${result.snapshotId}）',
            metadata: <String, dynamic>{
              'changed': result.changed,
              'snapshot_id': result.snapshotId,
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('批量编辑失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_snapshot',
      description: '为当前项目创建快照，返回快照 id。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'reason': <String, dynamic>{'type': 'string', 'description': '快照原因'},
        },
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        try {
          final s = await resolveStore();
          final snap = await s.snapshot(
            info.id,
            reason: (args['reason'] ?? 'manual').toString(),
          );
          return ToolResult.ok(
            '已创建快照 ${snap.id}（${snap.hashes.length} 个文件）',
            metadata: <String, dynamic>{
              'snapshot_id': snap.id,
              'count': snap.hashes.length,
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('创建快照失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_list_snapshots',
      description: '列出当前项目的快照（id、时间、原因）。',
      inputSchema: const <String, dynamic>{'type': 'object', 'properties': {}},
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        try {
          final s = await resolveStore();
          final snaps = await s.listSnapshots(info.id);
          if (snaps.isEmpty) return ToolResult.ok('还没有快照');
          final lines = snaps
              .map((x) => '- ${x.id} | ${x.createdAt} | ${x.reason}')
              .join('\n');
          return ToolResult.ok(
            '共 ${snaps.length} 个快照：\n$lines',
            metadata: <String, dynamic>{
              'snapshots': snaps
                  .map((x) => <String, dynamic>{
                    'id': x.id,
                    'createdAt': x.createdAt,
                    'reason': x.reason,
                  })
                  .toList(growable: false),
            },
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('列出快照失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_restore_snapshot',
      description: '恢复当前项目到指定快照（恢复前会再快照一次当前状态）。参数 snapshot_id。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'snapshot_id': <String, dynamic>{'type': 'string', 'description': '快照 ID'},
        },
        'required': <String>['snapshot_id'],
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        final snapId = (args['snapshot_id'] ?? '').toString().trim();
        if (snapId.isEmpty) return ToolResult.fail('请提供快照 ID');
        try {
          final s = await resolveStore();
          final count = await s.restoreSnapshot(info.id, snapId);
          final refreshed = await s.requireProject(info.id);
          ProjectScope.select(refreshed);
          return ToolResult.ok(
            '已恢复到快照 $snapId（$count 个文件）',
            metadata: <String, dynamic>{'snapshot_id': snapId, 'count': count},
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('恢复快照失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_export',
      description: '把当前项目导出为 ZIP 到导出目录，返回导出路径。',
      inputSchema: const <String, dynamic>{'type': 'object', 'properties': {}},
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        try {
          final s = await resolveStore();
          final path = await s.exportProject(info.id);
          return ToolResult.ok(
            '已导出项目到 $path',
            metadata: <String, dynamic>{'path': path, 'project_id': info.id},
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('导出项目失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_preview_start',
      description: '在隔离 WebView 中预览当前项目（默认断网；参数 allow_network=true 才开放 HTTPS）。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'allow_network': <String, dynamic>{'type': 'boolean', 'description': '是否开放 HTTPS 网络，默认 false'},
        },
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        try {
          await ProjectPreview.open(info, allowNetwork: args['allow_network'] == true);
          return ToolResult.ok(
            '已打开项目预览：${info.name}（${info.entry}）',
            metadata: <String, dynamic>{'project_id': info.id},
          );
        } on ProjectException catch (e) {
          return ToolResult.fail(e.message);
        } catch (e) {
          return ToolResult.fail('打开预览失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_build',
      description: '让已连接的电脑构建当前 Capacitor 项目的 APK 并回传手机；需要电脑端项目镜像为 Capacitor 工程。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'release': <String, dynamic>{'type': 'boolean', 'description': '是否构建 release（默认 debug）'},
        },
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        try {
          final r = await ProjectSyncClient().build(
            info.id,
            release: args['release'] == true,
          );
          if (r['ok'] != true) {
            return ToolResult.fail('${r['message'] ?? '电脑构建失败'}');
          }
          return ToolResult.ok(
            '${r['message'] ?? '电脑构建完成'}：${r['artifactPath'] ?? ''}',
            metadata: <String, dynamic>{
              'project_id': info.id,
              'artifact_path': r['artifactPath'],
              'sha256': r['sha256'],
              'bytes': r['bytes'],
              'job_id': r['jobId'],
              'package': r['package'],
            },
          );
        } catch (e) {
          return ToolResult.fail('电脑构建失败：$e');
        }
      },
    ),
    ToolDef(
      name: 'project_install',
      description: '校验并安装已回传的 APK：检查文件 SHA-256、包名、签名证书与版本，再通过既有提权安装通道安装。',
      inputSchema: const <String, dynamic>{
        'type': 'object',
        'properties': <String, dynamic>{
          'path': <String, dynamic>{'type': 'string', 'description': 'APK 绝对路径（/sdcard/khy-os 或 /sdcard/Download 下）'},
          'expected_sha256': <String, dynamic>{'type': 'string', 'description': '可选：期望的 SHA-256'},
          'expected_package': <String, dynamic>{'type': 'string', 'description': '可选：期望的包名'},
        },
        'required': <String>['path'],
      },
      permission: PermissionLevel.ask,
      execute: (args) async {
        final info = active();
        if (info == null) return noProject();
        final path = (args['path'] ?? '').toString().trim();
        if (path.isEmpty) return ToolResult.fail('请提供 APK 路径');
        try {
          final file = File(path);
          if (!file.existsSync()) return ToolResult.fail('APK 不存在：$path');
          final expectedSha = args['expected_sha256']?.toString() ?? '';
          final actualSha = ProjectContract.sha256Bytes(await file.readAsBytes());
          if (expectedSha.isNotEmpty && expectedSha != actualSha) {
            return ToolResult.fail('APK 校验失败：SHA-256 不一致');
          }
          final inspect = await ProjectBuildClient().inspectApk(path);
          if (inspect['ok'] != true) {
            return ToolResult.fail('${inspect['message'] ?? 'APK 检查失败'}');
          }
          final packageName = inspect['packageName']?.toString() ?? '';
          final expectedPackage = args['expected_package']?.toString() ?? '';
          if (expectedPackage.isNotEmpty && expectedPackage != packageName) {
            return ToolResult.fail(
              'APK 包名不一致：期望 $expectedPackage，实际 $packageName',
            );
          }
          if (inspect['matchesInstalledSigner'] == false) {
            return ToolResult.fail('APK 签名证书与已安装应用不一致，拒绝安装');
          }
          final install = await DeviceControl.installApk(path);
          if (!install.ok) {
            return ToolResult.fail('安装被拒（${install.code}）：${install.error}');
          }
          if (!install.elevated) {
            return ToolResult.fail(
              '未提权，安装不会生效（当前执行身份：App 自身 uid）；请先激活提权代理',
            );
          }
          final verify = await DeviceControl.execShell(
            'dumpsys package $packageName',
          );
          bool? postVerified;
          if (verify.success) {
            final m = RegExp(r'versionCode=(\d+)').firstMatch(verify.stdout);
            if (m != null) {
              postVerified =
                  int.tryParse(m.group(1)!) ==
                  (inspect['versionCode'] as num?)?.toInt();
            }
          }
          if (postVerified == false) {
            return ToolResult.fail('安装后版本校验失败：已安装版本与 APK 不一致');
          }
          final verifiedNote = postVerified == true ? '；安装后版本已核对' : '；安装后版本未核实';
          return ToolResult.ok(
            '已安装 $packageName v${inspect['versionName']} (${inspect['versionCode']})$verifiedNote',
            metadata: <String, dynamic>{
              'path': path,
              'sha256': actualSha,
              'package_name': packageName,
              'version_name': inspect['versionName'],
              'version_code': inspect['versionCode'],
              'debuggable': inspect['debuggable'],
              'signers': inspect['signers'],
              'post_install_verified': postVerified,
            },
          );
        } catch (e) {
          return ToolResult.fail('安装校验失败：$e');
        }
      },
    ),
  ];
}
