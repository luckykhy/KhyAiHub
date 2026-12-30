import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/collaboration/collaboration_protocol.dart';

void main() {
  test('mobile DTO parses every canonical golden-vector request', () {
    final file = File(
      '../../../../core/runtime/substrate/platform/packages/core/conformance/collaboration.vectors.json',
    );
    final bundle = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
    final vectors = (bundle['vectors'] as List)
        .cast<Map<String, dynamic>>()
        .where((vector) => vector['expectedRequest'] is Map)
        .toList();
    expect(vectors.length, greaterThanOrEqualTo(4));

    for (final vector in vectors) {
      final expected = Map<String, dynamic>.from(
        vector['expectedRequest'] as Map,
      );
      final request = CollaborationRequest.fromJson(expected);
      expect(request.requestId, expected['requestId']);
      expect(request.kind, expected['kind']);
      expect(
        request.correlationId.runId,
        (expected['correlationId'] as Map)['runId'],
      );
      expect(
        request.subject.argsDigest,
        (expected['subject'] as Map)['argsDigest'],
      );
      expect(request.toJson(), expected);
    }
  });

  test('legacy responses normalize without inventing scope', () {
    final allow = CollaborationResponse.fromLegacy(true);
    expect(allow.decision, 'allow');
    expect(allow.scope, 'once');

    final always = CollaborationResponse.fromLegacy({
      'behavior': 'allow-always',
    });
    expect(always.decision, 'allow');
    expect(always.scope, 'always');

    final session = CollaborationResponse.fromLegacy({
      'behavior': 'allow-session',
    });
    expect(session.scope, 'task');

    final answer = CollaborationResponse.fromLegacy({
      'behavior': 'allow',
      'updatedInput': {
        'answers': {
          'q-scope': ['Core', 'UI'],
        },
      },
    });
    expect(answer.answers?['q-scope'], ['Core', 'UI']);
    expect(
      CollaborationResponse.fromJson(answer.toJson()).answers,
      answer.answers,
    );
  });

  test('batch partial decisions and typed confirmation survive JSON', () {
    final response = CollaborationResponse(
      requestId: 'req-batch',
      decision: 'allow',
      scope: 'once',
      typed: 'YES',
      argsDigest: 'a' * 64,
      itemDecisions: [
        {'itemId': 'i1', 'decision': 'allow', 'scope': 'once'},
        {'itemId': 'i2', 'decision': 'deny', 'scope': 'once'},
      ],
    );
    final restored = CollaborationResponse.fromJson(
      jsonDecode(response.encode()) as Map<String, dynamic>,
    );
    expect(restored.typed, 'YES');
    expect(restored.itemDecisions, response.itemDecisions);
    expect(restored.argsDigest, 'a' * 64);
  });
}
