import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/tools/vision_tools.dart';

void main() {
  test('vision response reads normal content', () {
    expect(
      visionResponseText({
        'choices': [
          {
            'message': {'content': '{"x":500,"y":500,"found":true}'},
          },
        ],
      }),
      '{"x":500,"y":500,"found":true}',
    );
  });

  test('vision response reads text content blocks', () {
    expect(
      visionResponseText({
        'choices': [
          {
            'message': {
              'content': [
                {'type': 'text', 'text': '{"x":1,'},
                {'type': 'text', 'text': '"y":2}'},
              ],
            },
          },
        ],
      }),
      '{"x":1,"y":2}',
    );
  });

  test('vision response falls back to reasoning fields', () {
    for (final key in const ['reasoning_content', 'reasoning', 'thinking']) {
      expect(
        visionResponseText({
          'choices': [
            {
              'message': {'content': '', key: '{"found":false}'},
            },
          ],
        }),
        '{"found":false}',
        reason: '$key should be accepted when content is empty',
      );
    }
  });

  test('vision response returns empty for malformed or empty payloads', () {
    for (final payload in const <Map<String, dynamic>>[
      {},
      {'choices': []},
      {
        'choices': [{}],
      },
      {
        'choices': [
          {
            'message': {'content': ''},
          },
        ],
      },
    ]) {
      expect(visionResponseText(payload), isEmpty);
    }
  });
}
