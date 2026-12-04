package com.khyos.khy_os_client

/** Pure timing model for the non-interactive accessibility gesture indicator. */
internal enum class GestureFeedbackKind { TAP, SWIPE, LONG_PRESS }

internal enum class GestureFeedbackPhase { ACTIVE, RELEASING, ABORTED, FINISHED }

internal data class GestureFeedbackFrame(
    val phase: GestureFeedbackPhase,
    val headFraction: Float,
    val radiusDp: Float,
    val alpha: Float,
    val finished: Boolean,
)

/**
 * Times one visual gesture against the real AccessibilityService stroke duration.
 * [startedAtMs] and all terminal timestamps use the same monotonic clock.
 */
internal class GestureFeedbackTimeline(
    val kind: GestureFeedbackKind,
    durationMs: Int,
    private val startedAtMs: Long,
) {
    val durationMs: Int = durationMs.coerceAtLeast(1)
    private var terminalAtMs: Long? = null
    private var aborted = false

    fun complete(atMs: Long) {
        if (terminalAtMs == null && !aborted) terminalAtMs = atMs.coerceAtLeast(startedAtMs)
    }

    fun abort(atMs: Long) {
        if (terminalAtMs == null) {
            aborted = true
            terminalAtMs = atMs.coerceAtLeast(startedAtMs)
        }
    }

    fun frame(atMs: Long): GestureFeedbackFrame {
        val elapsed = (atMs - startedAtMs).coerceAtLeast(0L)
        val strokeProgress = (elapsed.toFloat() / durationMs).coerceIn(0f, 1f)
        val terminal = terminalAtMs
        if (terminal == null) {
            return GestureFeedbackFrame(
                phase = GestureFeedbackPhase.ACTIVE,
                headFraction = if (kind == GestureFeedbackKind.SWIPE) strokeProgress else 0f,
                radiusDp = if (kind == GestureFeedbackKind.LONG_PRESS) 25f + 4f * strokeProgress else 10f,
                alpha = 1f,
                finished = false,
            )
        }

        val releaseElapsed = (atMs - terminal).coerceAtLeast(0L)
        if (aborted) {
            val alpha = 1f - (releaseElapsed.toFloat() / ABORT_FADE_MS).coerceIn(0f, 1f)
            return GestureFeedbackFrame(
                phase = if (alpha <= 0f) GestureFeedbackPhase.FINISHED else GestureFeedbackPhase.ABORTED,
                headFraction = if (kind == GestureFeedbackKind.SWIPE) strokeProgress else 0f,
                radiusDp = if (kind == GestureFeedbackKind.LONG_PRESS) 29f else 10f,
                alpha = alpha,
                finished = alpha <= 0f,
            )
        }

        val releaseProgress = (releaseElapsed.toFloat() / RELEASE_FADE_MS).coerceIn(0f, 1f)
        val easedRelease = 1f - (1f - releaseProgress) * (1f - releaseProgress)
        val radius = when (kind) {
            GestureFeedbackKind.TAP -> 10f + 34f * easedRelease
            GestureFeedbackKind.LONG_PRESS -> 29f + 8f * easedRelease
            GestureFeedbackKind.SWIPE -> 7f
        }
        return GestureFeedbackFrame(
            phase = if (releaseProgress >= 1f) GestureFeedbackPhase.FINISHED else GestureFeedbackPhase.RELEASING,
            headFraction = if (kind == GestureFeedbackKind.SWIPE) 1f else 0f,
            radiusDp = radius,
            alpha = 1f - releaseProgress,
            finished = releaseProgress >= 1f,
        )
    }

    private companion object {
        const val RELEASE_FADE_MS = 320f
        const val ABORT_FADE_MS = 100f
    }
}
