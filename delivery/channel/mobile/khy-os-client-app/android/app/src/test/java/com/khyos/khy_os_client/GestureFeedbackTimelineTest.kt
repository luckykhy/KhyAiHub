package com.khyos.khy_os_client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GestureFeedbackTimelineTest {
    @Test
    fun tapHoldsDuringStrokeThenReleasesAfterCompletion() {
        val timeline = GestureFeedbackTimeline(GestureFeedbackKind.TAP, 50, 1_000L)

        val active = timeline.frame(1_025L)
        assertEquals(GestureFeedbackPhase.ACTIVE, active.phase)
        assertEquals(10f, active.radiusDp, 0.001f)
        assertEquals(1f, active.alpha, 0.001f)
        assertFalse(active.finished)

        timeline.complete(1_050L)
        val releasing = timeline.frame(1_210L)
        assertEquals(GestureFeedbackPhase.RELEASING, releasing.phase)
        assertTrue(releasing.radiusDp > 10f)
        assertTrue(releasing.alpha < 1f)
        assertTrue(timeline.frame(1_370L).finished)
    }

    @Test
    fun swipeHeadTracksRealStrokeDurationInsteadOfFixedAnimationLength() {
        val timeline = GestureFeedbackTimeline(GestureFeedbackKind.SWIPE, 2_000, 0L)

        assertEquals(0f, timeline.frame(0L).headFraction, 0.001f)
        assertEquals(0.21f, timeline.frame(420L).headFraction, 0.001f)
        assertEquals(0.5f, timeline.frame(1_000L).headFraction, 0.001f)
        val activeAtEnd = timeline.frame(2_000L)
        assertEquals(GestureFeedbackPhase.ACTIVE, activeAtEnd.phase)
        assertEquals(1f, activeAtEnd.headFraction, 0.001f)

        timeline.complete(2_000L)
        val releasing = timeline.frame(2_100L)
        assertEquals(GestureFeedbackPhase.RELEASING, releasing.phase)
        assertEquals(1f, releasing.headFraction, 0.001f)
    }

    @Test
    fun longPressRemainsHeldForTheWholeStroke() {
        val timeline = GestureFeedbackTimeline(GestureFeedbackKind.LONG_PRESS, 5_000, 100L)

        val early = timeline.frame(520L)
        val late = timeline.frame(5_099L)
        assertEquals(GestureFeedbackPhase.ACTIVE, early.phase)
        assertEquals(GestureFeedbackPhase.ACTIVE, late.phase)
        assertTrue(late.radiusDp > early.radiusDp)
        assertEquals(1f, late.alpha, 0.001f)

        timeline.complete(5_100L)
        assertEquals(GestureFeedbackPhase.RELEASING, timeline.frame(5_200L).phase)
    }

    @Test
    fun cancellationNeverProducesSuccessRelease() {
        val timeline = GestureFeedbackTimeline(GestureFeedbackKind.TAP, 50, 0L)
        timeline.abort(25L)
        timeline.complete(50L)

        val aborted = timeline.frame(50L)
        assertEquals(GestureFeedbackPhase.ABORTED, aborted.phase)
        assertEquals(10f, aborted.radiusDp, 0.001f)
        assertTrue(aborted.alpha < 1f)
        assertTrue(timeline.frame(125L).finished)
    }

    @Test
    fun nonPositiveDurationsAreClampedAndTerminalStateIsIdempotent() {
        val timeline = GestureFeedbackTimeline(GestureFeedbackKind.SWIPE, 0, 10L)
        assertEquals(1, timeline.durationMs)
        assertEquals(1f, timeline.frame(11L).headFraction, 0.001f)

        timeline.complete(20L)
        timeline.complete(30L)
        timeline.abort(40L)
        assertEquals(GestureFeedbackPhase.RELEASING, timeline.frame(40L).phase)
    }
}
