import 'package:flutter_test/flutter_test.dart';
import 'package:khy_os_client/core/services/chat_target.dart';
import 'package:khy_os_client/ui/screens/chat_screen_new.dart';

/// 「这一句话发给谁」的两处判定。
///
/// 2026-12-01 实拍：顶栏与快捷条都写着 mimo-v2.6-flash，回复元数据却是
/// script，正文是「drivers/ 目录里没有脚本定义」。根因是两处都只把 amoo
/// 当例外——先选过本地脚本、再从选择器点回同一个模型，目标就留在 script
/// 上，chip 继续报模型名。
void main() {
  group('选回同一个模型，目标也要切回助手', () {
    test('目标停在本地脚本：点同一个模型 id 也必须切回', () {
      final plan = planModelPick(
        targetId: 'script',
        currentModel: 'mimo-v2.6-flash',
        pickedId: 'mimo-v2.6-flash',
      );
      expect(
        plan.switchToAssistant,
        isTrue,
        reason: '目标还在 script 上，用户点的却是模型——不切回去就复现原 bug',
      );
      expect(plan.saveModel, isFalse, reason: '模型 id 没变，不必重复落盘');
    });

    test('已经在助手：模型 id 相同则什么都不做', () {
      final plan = planModelPick(
        targetId: ActiveDriverNotifier.kAssistantDriverId,
        currentModel: 'm',
        pickedId: 'm',
      );
      expect(plan.switchToAssistant, isFalse);
      expect(plan.saveModel, isFalse);
    });

    test('换另一个模型：切回助手 + 落盘', () {
      final plan = planModelPick(
        targetId: 'pc-bridge',
        currentModel: 'm1',
        pickedId: 'm2',
      );
      expect(plan.switchToAssistant, isTrue);
      expect(plan.saveModel, isTrue);
    });
  });

  group('目标标签不冒充模型', () {
    test('目标停在本地脚本时，chip 报 driver 名而不是模型名', () {
      expect(chatTargetLabel('script', 'mimo-v2.6-flash'), '本地脚本');
    });

    test('目标停在电脑桥时同理', () {
      expect(chatTargetLabel('pc-bridge', 'glm-4.6'), '电脑桥');
    });

    test('amoo 保持短名', () {
      expect(chatTargetLabel('amoo', 'glm-4.6'), 'Amoo');
    });

    test('助手才显示模型名：空配置说选模型，长名中间省略', () {
      expect(
        chatTargetLabel(ActiveDriverNotifier.kAssistantDriverId, 'glm-4.6'),
        'glm-4.6',
      );
      expect(
        chatTargetLabel(ActiveDriverNotifier.kAssistantDriverId, ''),
        '选模型',
      );
      final long = chatTargetLabel(
        ActiveDriverNotifier.kAssistantDriverId,
        'vendor/mimo-v2.6-flash:free',
      );
      expect(long, contains('…'));
      expect(long, startsWith('vendor/mimo'));
    });
  });
}
