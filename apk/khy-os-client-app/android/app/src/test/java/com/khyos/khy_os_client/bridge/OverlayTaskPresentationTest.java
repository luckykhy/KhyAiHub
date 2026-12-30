package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class OverlayTaskPresentationTest {
    private OverlayTaskPresentation.Result project(String phase, String summary,
                                                   String step, String result,
                                                   String error, String tool,
                                                   String target) {
        return OverlayTaskPresentation.project(phase, summary, step, result, error,
                "hint", "local", "00:03", false, tool, target);
    }

    @Test public void errorAppearsOnceAndDoesNotRepeatResult() {
        OverlayTaskPresentation.Result r = project("error", "任务失败",
                "失败", "上游异常(502)", "上游异常(502)", null, null);
        assertEquals("上游异常(502)", r.statusBody);
        assertFalse(r.statusBody.contains("失败失败"));
        assertTrue(r.metaLines.contains("任务：任务失败"));
    }

    @Test public void doneUsesResultAndMovesSummaryToMetaOnlyWhenDistinct() {
        OverlayTaskPresentation.Result r = project("done", "已完成",
                "完成", "文件已生成", "", null, null);
        assertEquals("文件已生成", r.statusBody);
        assertFalse(r.metaLines.contains("任务：已完成"));
    }

    @Test public void approvalOwnsToolAndTarget() {
        OverlayTaskPresentation.Result r = project("awaiting_approval",
                "vision_tap 搜索框", "vision_tap 搜索框", "", "",
                "vision_tap", "搜索框");
        assertEquals("等待授权", r.statusBody);
        assertTrue(r.approvalVisible);
        assertEquals("vision_tap", r.approvalTool);
        assertEquals("搜索框", r.approvalTarget);
        assertFalse(r.statusBody.contains("vision_tap"));
    }

    @Test public void runningStepDoesNotDuplicateSummary() {
        OverlayTaskPresentation.Result r = project("acting", "打开微信",
                "打开微信", "", "", null, null);
        assertEquals("打开微信", r.statusBody);
        assertFalse(r.metaLines.contains("任务：打开微信"));
    }

    @Test public void capsuleAndPanelShareCanonicalStatus() {
        OverlayTaskPresentation.Result r = project("error", "任务失败",
                "", "", "网络不可用", null, null);
        assertEquals(OverlayTaskPresentation.abbrev(r.statusBody, 30), r.capsuleTitle);
        assertEquals("点按展开原因", r.capsuleSubtitle);
    }

    @Test public void capsuleUsesShortVisionStagesInsteadOfTruncatedAction() {
        assertEquals("视觉识别中", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 正在识别屏幕内容（vision-model）…"));
        assertEquals("正在截屏", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 正在截取当前屏幕…"));
        assertEquals("识别完成", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 屏幕识别完成，正在解析结果…"));
        assertEquals("正在点击目标", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 正在点击识别到的「发送」…"));
        assertEquals("视觉识别失败", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 已识别目标，但点击失败"));
        assertEquals("读取界面", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 正在读取 UI 树…"));
        assertEquals("OCR 识别中", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 正在进行 OCR 识别…"));
        assertEquals("返回目标应用", OverlayTaskPresentation.capsuleStatus(
                "第 2/15 步 · 正在返回目标应用"));
    }

    @Test public void capsuleKeepsFullStatusInPanelButShortensOnlyTitle() {
        OverlayTaskPresentation.Result r = project("acting",
                "第 2/15 步 · 正在识别屏幕内容（vision-model）…",
                "第 2/15 步 · 正在识别屏幕内容（vision-model）…",
                "", "", null, null);
        assertEquals("视觉识别中", r.capsuleTitle);
        assertTrue(r.statusBody.contains("vision-model"));
    }

    @Test public void duplicateDetectionNormalizesWhitespace() {
        assertTrue(OverlayTaskPresentation.duplicateOf(" 上游   异常 ", "上游异常"));
        assertFalse(OverlayTaskPresentation.duplicateOf("打开微信", "打开设置"));
    }
}
