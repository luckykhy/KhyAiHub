package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class PetPolicyTest {
    @Test
    public void approvalWinsOverActiveWork() {
        PetPolicy.Snapshot snapshot = new PetPolicy.Snapshot();
        snapshot.taskPhase = "acting";
        snapshot.pendingTool = "shell";
        snapshot.pendingTarget = "rm build-output";

        PetPolicy.Decision decision = PetPolicy.decide(snapshot);

        assertEquals(PetPolicy.Mood.APPROVAL, decision.mood);
        assertEquals("act_flash", decision.asset);
        assertTrue(decision.bubble.contains("shell"));
        assertTrue(decision.bubble.contains("rm build-output"));
    }

    @Test
    public void workingUsesActionAndStepProgress() {
        PetPolicy.Snapshot snapshot = new PetPolicy.Snapshot();
        snapshot.taskPhase = "thinking";
        snapshot.lastAction = "正在分析 APK 结构";
        snapshot.stepIndex = 2;
        snapshot.totalSteps = 5;

        PetPolicy.Decision decision = PetPolicy.decide(snapshot);

        assertEquals(PetPolicy.Mood.WORKING, decision.mood);
        assertEquals("act_walk", decision.asset);
        assertTrue(decision.bubble.contains("2/5"));
    }

    @Test
    public void doneAndErrorUseDifferentFeedback() {
        PetPolicy.Snapshot done = new PetPolicy.Snapshot();
        done.taskPhase = "done";
        done.result = "已生成 APK";
        PetPolicy.Decision doneDecision = PetPolicy.decide(done);
        assertEquals(PetPolicy.Mood.SUCCESS, doneDecision.mood);
        assertTrue(doneDecision.bubble.contains("已生成 APK"));

        PetPolicy.Snapshot error = new PetPolicy.Snapshot();
        error.taskPhase = "error";
        error.error = "签名失败：证书过期";
        PetPolicy.Decision errorDecision = PetPolicy.decide(error);
        assertEquals(PetPolicy.Mood.ERROR, errorDecision.mood);
        assertTrue(errorDecision.bubble.contains("证书过期"));
    }

    @Test
    public void notificationAndConnectionAreVisibleButBelowTaskStates() {
        PetPolicy.Snapshot snapshot = new PetPolicy.Snapshot();
        snapshot.notificationPending = 3;
        snapshot.pcConnected = true;
        snapshot.bridgeRunning = true;

        PetPolicy.Decision notice = PetPolicy.decide(snapshot);
        assertEquals(PetPolicy.Mood.NOTICE, notice.mood);
        assertTrue(notice.bubble.contains("3"));

        snapshot.notificationPending = 0;
        PetPolicy.Decision connected = PetPolicy.decide(snapshot);
        assertEquals(PetPolicy.Mood.CONNECTED, connected.mood);
        assertTrue(connected.bubble.contains("auth:ok"));
    }

    @Test
    public void idleWithoutBridgeGivesActionableState() {
        PetPolicy.Snapshot snapshot = new PetPolicy.Snapshot();
        snapshot.bridgeRunning = false;

        PetPolicy.Decision decision = PetPolicy.decide(snapshot);

        assertEquals(PetPolicy.Mood.IDLE, decision.mood);
        assertTrue(decision.bubble.contains("设置"));
    }
}
