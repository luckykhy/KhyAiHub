import 'dart:convert';

/// Read-only DTOs for the canonical @khy/core collaboration contract.
///
/// This adapter intentionally does not execute tools or persist grants. Production
/// wiring belongs to the task runtime after ARCH-232 lands.
class CollaborationScope {
  CollaborationScope({
    required this.turnId,
    required this.runId,
    this.taskId,
    this.callId,
  });

  factory CollaborationScope.fromJson(Map<String, dynamic> json) =>
      CollaborationScope(
        turnId: json['turnId'] as String,
        runId: json['runId'] as String,
        taskId: json['taskId'] as String?,
        callId: json['callId'] as String?,
      );

  final String turnId;
  final String runId;
  final String? taskId;
  final String? callId;

  Map<String, dynamic> toJson() => {
    'turnId': turnId,
    'runId': runId,
    if (taskId != null) 'taskId': taskId,
    if (callId != null) 'callId': callId,
  };
}

class CollaborationSubject {
  CollaborationSubject({
    required this.tool,
    required this.target,
    required this.argsDigest,
    required this.risk,
    required this.irreversible,
    required this.policyVersion,
  });

  factory CollaborationSubject.fromJson(Map<String, dynamic> json) =>
      CollaborationSubject(
        tool: json['tool'] as String,
        target: json['target'] as String,
        argsDigest: json['argsDigest'] as String,
        risk: json['risk'] as String,
        irreversible: json['irreversible'] as bool,
        policyVersion: json['policyVersion'] as String,
      );

  final String tool;
  final String target;
  final String argsDigest;
  final String risk;
  final bool irreversible;
  final String policyVersion;

  Map<String, dynamic> toJson() => {
    'tool': tool,
    'target': target,
    'argsDigest': argsDigest,
    'risk': risk,
    'irreversible': irreversible,
    'policyVersion': policyVersion,
  };
}

class CollaborationItem {
  CollaborationItem({
    required this.itemId,
    required this.callId,
    required this.toolName,
    required this.action,
    required this.resource,
    required this.risk,
    required this.redlines,
    required this.fingerprint,
    this.diffSummary,
  });

  factory CollaborationItem.fromJson(Map<String, dynamic> json) =>
      CollaborationItem(
        itemId: json['itemId'] as String,
        callId: json['callId'] as String,
        toolName: json['toolName'] as String,
        action: json['action'] as String,
        resource: json['resource'] as String,
        risk: json['risk'] as String,
        redlines: List<String>.from(json['redlines'] as List),
        fingerprint: json['fingerprint'] as String,
        diffSummary: json['diffSummary'] as String?,
      );

  final String itemId;
  final String callId;
  final String toolName;
  final String action;
  final String resource;
  final String risk;
  final List<String> redlines;
  final String fingerprint;
  final String? diffSummary;

  Map<String, dynamic> toJson() => {
    'itemId': itemId,
    'callId': callId,
    'toolName': toolName,
    'action': action,
    'resource': resource,
    'risk': risk,
    'redlines': redlines,
    'fingerprint': fingerprint,
    if (diffSummary != null) 'diffSummary': diffSummary,
  };
}

class CollaborationQuestionOption {
  CollaborationQuestionOption({
    required this.id,
    required this.label,
    this.description,
    this.preview,
  });

  factory CollaborationQuestionOption.fromJson(Map<String, dynamic> json) =>
      CollaborationQuestionOption(
        id: json['id'] as String,
        label: json['label'] as String,
        description: json['description'] as String?,
        preview: json['preview'],
      );

  final String id;
  final String label;
  final String? description;
  final dynamic preview;

  Map<String, dynamic> toJson() => {
    'id': id,
    'label': label,
    if (description != null) 'description': description,
    if (preview != null) 'preview': preview,
  };
}

class CollaborationQuestion {
  CollaborationQuestion({
    required this.questionId,
    required this.header,
    required this.question,
    required this.options,
    required this.multiSelect,
    required this.allowCustom,
    this.description,
    this.recommendedOptionId,
  });

  factory CollaborationQuestion.fromJson(Map<String, dynamic> json) =>
      CollaborationQuestion(
        questionId: json['questionId'] as String,
        header: json['header'] as String,
        question: json['question'] as String,
        options: (json['options'] as List)
            .map(
              (entry) => CollaborationQuestionOption.fromJson(
                Map<String, dynamic>.from(entry as Map),
              ),
            )
            .toList(),
        multiSelect: json['multiSelect'] as bool,
        allowCustom: json['allowCustom'] as bool,
        description: json['description'] as String?,
        recommendedOptionId: json['recommendedOptionId'] as String?,
      );

  final String questionId;
  final String header;
  final String question;
  final List<CollaborationQuestionOption> options;
  final bool multiSelect;
  final bool allowCustom;
  final String? description;
  final String? recommendedOptionId;

  Map<String, dynamic> toJson() => {
    'questionId': questionId,
    'header': header,
    'question': question,
    'options': options.map((entry) => entry.toJson()).toList(),
    'multiSelect': multiSelect,
    'allowCustom': allowCustom,
    if (description != null) 'description': description,
    if (recommendedOptionId != null) 'recommendedOptionId': recommendedOptionId,
  };
}

class CollaborationAction {
  CollaborationAction({
    required this.id,
    required this.label,
    required this.decision,
    required this.scope,
    this.description,
    this.recommended,
    this.dangerous,
    this.requiresTyped,
  });

  factory CollaborationAction.fromJson(Map<String, dynamic> json) =>
      CollaborationAction(
        id: json['id'] as String,
        label: json['label'] as String,
        decision: json['decision'] as String,
        scope: json['scope'] as String,
        description: json['description'] as String?,
        recommended: json['recommended'] as bool?,
        dangerous: json['dangerous'] as bool?,
        requiresTyped: json['requiresTyped'] as bool?,
      );

  final String id;
  final String label;
  final String decision;
  final String scope;
  final String? description;
  final bool? recommended;
  final bool? dangerous;
  final bool? requiresTyped;

  Map<String, dynamic> toJson() => {
    'id': id,
    'label': label,
    'decision': decision,
    'scope': scope,
    if (description != null) 'description': description,
    if (recommended != null) 'recommended': recommended,
    if (dangerous != null) 'dangerous': dangerous,
    if (requiresTyped != null) 'requiresTyped': requiresTyped,
  };
}

class CollaborationRequest {
  CollaborationRequest({
    required this.kind,
    required this.requestId,
    required this.correlationId,
    required this.subject,
    required this.title,
    required this.summary,
    required this.actions,
    required this.items,
    required this.questions,
    this.requireTyped,
    this.expiresAt,
    this.stage,
  });

  factory CollaborationRequest.fromJson(Map<String, dynamic> json) {
    if (json['version'] != 1 || json['subtype'] != 'can_use_tool') {
      throw const FormatException('unsupported collaboration envelope');
    }
    return CollaborationRequest(
      kind: json['kind'] as String,
      requestId: json['requestId'] as String,
      correlationId: CollaborationScope.fromJson(
        Map<String, dynamic>.from(json['correlationId'] as Map),
      ),
      subject: CollaborationSubject.fromJson(
        Map<String, dynamic>.from(json['subject'] as Map),
      ),
      title: (json['presentation'] as Map)['title'] as String,
      summary: (json['presentation'] as Map)['summary'] as String,
      actions: (json['actions'] as List)
          .map(
            (entry) => CollaborationAction.fromJson(
              Map<String, dynamic>.from(entry as Map),
            ),
          )
          .toList(),
      items: (json['items'] as List)
          .map(
            (entry) => CollaborationItem.fromJson(
              Map<String, dynamic>.from(entry as Map),
            ),
          )
          .toList(),
      questions: (json['questions'] as List)
          .map(
            (entry) => CollaborationQuestion.fromJson(
              Map<String, dynamic>.from(entry as Map),
            ),
          )
          .toList(),
      requireTyped: json['requireTyped'] as bool?,
      expiresAt: json['expiresAt'],
      stage: json['stage'] as String?,
    );
  }

  final String kind;
  final String requestId;
  final CollaborationScope correlationId;
  final CollaborationSubject subject;
  final String title;
  final String summary;
  final List<CollaborationAction> actions;
  final List<CollaborationItem> items;
  final List<CollaborationQuestion> questions;
  final bool? requireTyped;
  final dynamic expiresAt;
  final String? stage;

  Map<String, dynamic> toJson() => {
    'version': 1,
    'subtype': 'can_use_tool',
    'kind': kind,
    'requestId': requestId,
    'correlationId': correlationId.toJson(),
    'subject': subject.toJson(),
    'presentation': {'title': title, 'summary': summary},
    'actions': actions.map((entry) => entry.toJson()).toList(),
    'items': items.map((entry) => entry.toJson()).toList(),
    'questions': questions.map((entry) => entry.toJson()).toList(),
    if (requireTyped != null) 'requireTyped': requireTyped,
    if (expiresAt != null) 'expiresAt': expiresAt,
    if (stage != null) 'stage': stage,
  };
}

class CollaborationResponse {
  CollaborationResponse({
    required this.requestId,
    required this.decision,
    required this.scope,
    this.actionId,
    this.typed,
    this.answers,
    this.itemDecisions,
    this.argsDigest,
  });

  factory CollaborationResponse.fromJson(Map<String, dynamic> json) =>
      CollaborationResponse(
        requestId: json['requestId'] as String,
        decision: json['decision'] as String,
        scope: json['scope'] as String,
        actionId: json['actionId'] as String?,
        typed: json['typed'] as String?,
        answers: json['answers'] as Map?,
        itemDecisions: json['itemDecisions'],
        argsDigest: json['argsDigest'] as String?,
      );

  factory CollaborationResponse.fromLegacy(dynamic value) {
    if (value == true) {
      return CollaborationResponse(
        requestId: '',
        decision: 'allow',
        scope: 'once',
      );
    }
    if (value == false || value == null) {
      return CollaborationResponse(
        requestId: '',
        decision: 'deny',
        scope: 'once',
      );
    }
    if (value is! Map) {
      throw const FormatException('invalid collaboration response');
    }
    final json = Map<String, dynamic>.from(value);
    final behavior = json['behavior'] as String?;
    final decision = behavior == 'allow-always'
        ? 'allow'
        : behavior == 'allow-session'
        ? 'allow'
        : behavior ?? json['decision'] as String? ?? 'deny';
    final scope = behavior == 'allow-always'
        ? 'always'
        : behavior == 'allow-session'
        ? 'task'
        : json['scope'] as String? ?? 'once';
    final updated = json['updatedInput'] as Map?;
    return CollaborationResponse(
      requestId: json['requestId'] as String? ?? '',
      decision: decision,
      scope: scope,
      actionId: json['actionId'] as String?,
      typed: json['typed'] as String?,
      answers: (json['answers'] as Map?) ?? (updated?['answers'] as Map?),
      itemDecisions: json['itemDecisions'] ?? updated?['itemDecisions'],
      argsDigest:
          json['argsDigest'] as String? ?? updated?['argsDigest'] as String?,
    );
  }

  final String requestId;
  final String decision;
  final String scope;
  final String? actionId;
  final String? typed;
  final Map? answers;
  final dynamic itemDecisions;
  final String? argsDigest;

  Map<String, dynamic> toJson() => {
    'version': 1,
    'requestId': requestId,
    'decision': decision,
    'scope': scope,
    if (actionId != null) 'actionId': actionId,
    if (typed != null) 'typed': typed,
    if (answers != null) 'answers': answers,
    if (itemDecisions != null) 'itemDecisions': itemDecisions,
    if (argsDigest != null) 'argsDigest': argsDigest,
  };

  String encode() => jsonEncode(toJson());
}
