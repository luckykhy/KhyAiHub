import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/update_check_service.dart';
import 'package:khy_os_client/core/services/update_manifest.dart';

/// F-13 unified update manifest mirror tests. The shared fixture is generated
/// from the JS contract so both sides verify the same signing payload, rollout
/// buckets, SemVer ordering and offer decisions.
void main() {
  final fixtureFile = File('test/fixtures/update_manifest_vectors.json');
  final fixture = jsonDecode(fixtureFile.readAsStringSync()) as Map<String, dynamic>;
  final manifests = fixture['manifests'] as Map<String, dynamic>;
  final publicKeyPem = fixture['publicKeyPem'] as String;
  final otherPublicKeyPem = fixture['otherPublicKeyPem'] as String;
  final nowMs = fixture['nowMs'] as int;
  final lowDevice = (fixture['rolloutVectors'] as List)
      .cast<Map<String, dynamic>>()
      .firstWhere((v) => v['name'] == 'low-bucket-included')['deviceId'] as String;
  final highDevice = (fixture['rolloutVectors'] as List)
      .cast<Map<String, dynamic>>()
      .firstWhere((v) => v['name'] == 'high-bucket-excluded')['deviceId'] as String;

  Map<String, dynamic> cloneManifest(String key) =>
      jsonDecode(jsonEncode(manifests[key]!)) as Map<String, dynamic>;

  group('parseUpdateManifest', () {
    test('validates and normalizes the shared valid manifest', () {
      final raw = cloneManifest('valid');
      final parsed = parseUpdateManifest(raw);
      expect(parsed.ok, isTrue, reason: parsed.errors.join('; '));
      final manifest = parsed.manifest!;
      expect(manifest.schema, kUpdateManifestVersion);
      expect(manifest.version, '1.2.0');
      expect(manifest.channel, 'stable');
      expect(manifest.mandatory, isFalse);
      expect(manifest.assets, hasLength(2));
      expect(manifest.assets.first.sha256, 'a' * 64);
      expect(parseUpdateManifest(jsonEncode(raw)).ok, isTrue);
    });

    test('normalizes uppercase sha256 and defaults mandatory to false', () {
      final raw = cloneManifest('valid');
      (raw['assets'] as List).first['sha256'] = 'A' * 64;
      raw.remove('mandatory');
      final parsed = parseUpdateManifest(raw);
      expect(parsed.ok, isTrue);
      expect(parsed.manifest!.assets.first.sha256, 'a' * 64);
      expect(parsed.manifest!.mandatory, isFalse);
    });

    test('rejects malformed manifests', () {
      final cases = <String, void Function(Map<String, dynamic>)>{
        'wrong schema': (m) => m['schema'] = 2,
        'bad version': (m) => m['version'] = 'v1.2',
        'bad channel': (m) => m['channel'] = 'nightly',
        'bad releasedAt': (m) => m['releasedAt'] = 'not-a-date',
        'bad platform': (m) => (m['assets'] as List).first['platform'] = 'ios',
        'http asset url': (m) => (m['assets'] as List).first['url'] = 'http://example.invalid/a.exe',
        'bad sha256': (m) => (m['assets'] as List).first['sha256'] = 'abc',
        'zero size': (m) => (m['assets'] as List).first['size'] = 0,
        'rollout percent too high': (m) => (m['rollout'] as Map)['percent'] = 101,
        'rollout salt missing': (m) => (m['rollout'] as Map)['salt'] = '',
        'missing signature': (m) => m['signature'] = '',
        'unknown field': (m) => m['extra'] = 'unsigned',
      };
      for (final entry in cases.entries) {
        final raw = cloneManifest('valid');
        entry.value(raw);
        final result = parseUpdateManifest(raw);
        expect(result.ok, isFalse, reason: entry.key);
        expect(result.errors, isNotEmpty, reason: entry.key);
      }
      expect(parseUpdateManifest('{not json').ok, isFalse);
      expect(parseUpdateManifest(null).ok, isFalse);
    });
  });

  group('canonical signing payload', () {
    test('matches the JS canonical payload byte for byte', () {
      final manifest = parseUpdateManifest(cloneManifest('valid')).manifest!;
      expect(
        updateManifestSigningPayload(manifest),
        fixture['signingPayload'],
      );
      expect(
        updateManifestSigningPayload(cloneManifest('valid')),
        fixture['signingPayload'],
      );
    });

    test('is stable under key reordering', () {
      final raw = cloneManifest('valid');
      final reordered = <String, dynamic>{
        'keyId': raw['keyId'],
        'signature': raw['signature'],
        'rollout': <String, dynamic>{
          'salt': (raw['rollout'] as Map)['salt'],
          'percent': (raw['rollout'] as Map)['percent'],
        },
        'assets': (raw['assets'] as List)
            .map((asset) => <String, dynamic>{
                  'size': (asset as Map)['size'],
                  'url': asset['url'],
                  'sha256': asset['sha256'],
                  'arch': asset['arch'],
                  'platform': asset['platform'],
                })
            .toList(),
        'mandatory': false,
        'minVersion': raw['minVersion'],
        'notes': raw['notes'],
        'releasedAt': raw['releasedAt'],
        'channel': raw['channel'],
        'version': raw['version'],
        'schema': 1,
      };
      expect(updateManifestSigningPayload(reordered), fixture['signingPayload']);
      expect(
        () => updateManifestSigningPayload(<String, dynamic>{'schema': 1}),
        throwsFormatException,
      );
    });
  });

  group('Ed25519 signature verification', () {
    test('accepts valid hex and base64 signatures', () {
      final valid = parseUpdateManifest(cloneManifest('valid')).manifest!;
      expect(verifyUpdateManifestSignature(valid, publicKeyPem), isTrue);
      final asBase64 = cloneManifest('valid')
        ..['signature'] = fixture['signatureBase64'];
      expect(verifyUpdateManifestSignature(asBase64, publicKeyPem), isTrue);
      expect(
        verifyUpdateManifestSignature(manifests['mandatory'], publicKeyPem),
        isTrue,
      );
    });

    test('rejects wrong key, malformed keys/signatures and tampered manifests', () {
      final valid = cloneManifest('valid');
      expect(verifyUpdateManifestSignature(valid, otherPublicKeyPem), isFalse);
      expect(verifyUpdateManifestSignature(valid, ''), isFalse);
      expect(verifyUpdateManifestSignature(valid, 'not a pem'), isFalse);
      expect(
        verifyUpdateManifestSignature(valid, fixture['publicKeyRawBase64'] as String),
        isFalse,
      );
      expect(
        verifyUpdateManifestSignature(valid..['signature'] = 'zz', publicKeyPem),
        isFalse,
      );
      expect(
        verifyUpdateManifestSignature(
          cloneManifest('valid')..['signature'] = 'a' * 126,
          publicKeyPem,
        ),
        isFalse,
      );

      final tamperNotes = cloneManifest('valid')
        ..['notes'] = '${manifests['valid']!['notes']} tampered';
      expect(verifyUpdateManifestSignature(tamperNotes, publicKeyPem), isFalse);

      final tamperVersion = cloneManifest('valid')..['version'] = '9.9.9';
      expect(verifyUpdateManifestSignature(tamperVersion, publicKeyPem), isFalse);

      final tamperAsset = cloneManifest('valid');
      (tamperAsset['assets'] as List).first['sha256'] = 'f' * 64;
      expect(verifyUpdateManifestSignature(tamperAsset, publicKeyPem), isFalse);

      final tamperRollout = cloneManifest('valid');
      (tamperRollout['rollout'] as Map)['percent'] = 1;
      expect(verifyUpdateManifestSignature(tamperRollout, publicKeyPem), isFalse);
    });
  });

  group('compareSemver', () {
    test('matches every shared vector', () {
      for (final vector in (fixture['semverVectors'] as List).cast<Map<String, dynamic>>()) {
        expect(
          compareSemver(vector['a'] as String, vector['b'] as String),
          vector['expected'],
          reason: '${vector['a']} vs ${vector['b']}',
        );
      }
      expect(compareSemver('not-a-version', '1.0.0'), -1);
      expect(compareSemver('not-a-version', 'not-a-version'), 0);
    });
  });

  group('rollout deterministic hash', () {
    test('matches shared buckets and eligibility vectors', () {
      for (final vector in (fixture['rolloutVectors'] as List).cast<Map<String, dynamic>>()) {
        final bucket = rolloutBucket(
          vector['deviceId'] as String,
          <String, dynamic>{'salt': vector['salt']},
        );
        expect(bucket, isNotNull, reason: vector['name'] as String?);
        expect(
          bucket!,
          closeTo((vector['bucket'] as num).toDouble(), 1e-9),
          reason: vector['name'] as String?,
        );
        expect(
          isRolloutEligible(
            vector['deviceId'] as String,
            <String, dynamic>{
              'salt': vector['salt'],
              'percent': vector['percent'],
            },
          ),
          vector['eligible'],
          reason: vector['name'] as String?,
        );
      }
    });

    test('percent boundaries are strict and deterministic', () {
      final rollout = <String, dynamic>{'salt': 'rollout-salt-2026', 'percent': 50};
      expect(isRolloutEligible(lowDevice, rollout), isTrue);
      expect(isRolloutEligible(highDevice, rollout), isFalse);
      expect(isRolloutEligible(lowDevice, rollout), isTrue);
      final exact = rolloutBucket(lowDevice, rollout)!;
      expect(
        isRolloutEligible(lowDevice, <String, dynamic>{'salt': rollout['salt'], 'percent': exact}),
        isFalse,
      );
      expect(
        isRolloutEligible(
          lowDevice,
          <String, dynamic>{'salt': rollout['salt'], 'percent': exact + 0.000001},
        ),
        isTrue,
      );
      expect(
        isRolloutEligible(lowDevice, <String, dynamic>{'salt': rollout['salt'], 'percent': 0}),
        isFalse,
      );
      expect(
        isRolloutEligible(highDevice, <String, dynamic>{'salt': rollout['salt'], 'percent': 100}),
        isTrue,
      );
      expect(isRolloutEligible('', <String, dynamic>{'salt': rollout['salt'], 'percent': 100}), isFalse);
      expect(
        isRolloutEligible(lowDevice, <String, dynamic>{'salt': rollout['salt'], 'percent': 101}),
        isFalse,
      );
      expect(isRolloutEligible(lowDevice, <String, dynamic>{'salt': '', 'percent': 50}), isFalse);
    });
  });

  group('shouldOfferUpdate', () {
    test('matches every shared decision vector', () {
      for (final vector in (fixture['decisionVectors'] as List).cast<Map<String, dynamic>>()) {
        final decision = shouldOfferUpdate(
          manifest: manifests[vector['manifestKey']],
          currentVersion: vector['currentVersion'] as String,
          deviceId: vector['deviceId'] as String,
          channel: vector['channel'] as String,
          nowMs: vector['nowMs'] as int,
        );
        final name = vector['name'] as String;
        expect(decision.offer, vector['offer'], reason: '$name.offer');
        expect(decision.available, vector['offer'], reason: '$name.available');
        expect(decision.reason, vector['reason'], reason: '$name.reason');
        expect(decision.mandatory, vector['mandatory'], reason: '$name.mandatory');
        expect(decision.rolloutEligible, vector['rolloutEligible'], reason: '$name.rolloutEligible');
        expect(decision.manualConfirmationRequired, vector['manualConfirmationRequired'],
            reason: '$name.manualConfirmationRequired');
      }
    });

    test('invalid manifest never offers and still requires manual confirmation', () {
      final decision = shouldOfferUpdate(
        manifest: <String, dynamic>{'schema': 9},
        currentVersion: '1.0.0',
        deviceId: lowDevice,
        channel: 'stable',
      );
      expect(decision.offer, isFalse);
      expect(decision.reason, UpdateManifestDecisionReasons.invalidManifest);
      expect(decision.manualConfirmationRequired, isTrue);
    });
  });

  group('UpdateCheckResult optional manifest integration', () {
    test('parses and verifies manifest when present without changing existing verdict', () {
      final result = UpdateCheckResult.fromJson(
        <String, dynamic>{
          'releaseChannel': 'stable',
          'latest': '1.2.0',
          'sources': const <Map<String, dynamic>>[],
          'manifest': cloneManifest('valid'),
        },
        current: '1.1.0',
        publicKeyPem: publicKeyPem,
        deviceId: lowDevice,
        channel: 'stable',
        nowMs: nowMs,
      );
      expect(result.verdict, UpdateVerdict.updateAvailable);
      expect(result.manifest, isNotNull);
      expect(result.manifest!.version, '1.2.0');
      expect(result.manifestVerified, isTrue);
      expect(result.manifestError, isNull);
      expect(result.manifestDecision, isNotNull);
      expect(result.manifestDecision!.offer, isTrue);
      expect(result.manifestDecision!.manualConfirmationRequired, isTrue);
    });

    test('tampered manifest fails verification and exposes no usable manifest', () {
      final tampered = cloneManifest('valid')
        ..['notes'] = '${manifests['valid']!['notes']} tampered';
      final result = UpdateCheckResult.fromJson(
        <String, dynamic>{
          'releaseChannel': 'stable',
          'latest': '1.2.0',
          'sources': const <Map<String, dynamic>>[],
          'manifest': tampered,
        },
        current: '1.1.0',
        publicKeyPem: publicKeyPem,
        deviceId: lowDevice,
        channel: 'stable',
        nowMs: nowMs,
      );
      expect(result.verdict, UpdateVerdict.updateAvailable);
      expect(result.manifest, isNull);
      expect(result.manifestVerified, isFalse);
      expect(result.manifestError, 'signature_invalid');
      expect(result.manifestDecision, isNull);
    });

    test('payload without manifest keeps existing behavior untouched', () {
      final result = UpdateCheckResult.fromJson(
        <String, dynamic>{
          'releaseChannel': 'stable',
          'latest': '1.1.7',
          'sources': const <Map<String, dynamic>>[],
        },
        current: '1.1.17',
      );
      expect(result.verdict, UpdateVerdict.upToDate);
      expect(result.manifest, isNull);
      expect(result.manifestVerified, isFalse);
      expect(result.manifestDecision, isNull);
    });
  });
}
