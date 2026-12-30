package com.khyos.khy_os_client.shell

import android.content.Context
import java.lang.reflect.Modifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/** Structural and candidate-budget tests for the AgentBus ADB bootstrap path. */
class ElevationBootstrapAgentBusTest {

    @Test
    fun `agentbus candidates are deduplicated and capped`() {
        val discovered = (1..10).map { "192.0.2.$it:5555" }
        val candidates = ElevationBootstrap.agentBusCandidates(
            remembered = "192.0.2.1:5555",
            discovered = discovered,
        )

        assertEquals(ElevationBootstrap.MAX_AGENT_BUS_CANDIDATES, candidates.size)
        assertEquals(
            listOf("192.0.2.1:5555", "192.0.2.2:5555", "192.0.2.3:5555", "192.0.2.4:5555"),
            candidates,
        )
    }

    @Test
    fun `live discovered endpoints precede a stale remembered endpoint`() {
        val candidates = ElevationBootstrap.agentBusCandidates(
            remembered = "192.168.2.60:33629",
            discovered = listOf("192.168.2.61:39615"),
        )

        assertEquals(listOf("192.168.2.61:39615", "192.168.2.60:33629"), candidates)
    }

    @Test
    fun `a remembered endpoint already discovered keeps its live position`() {
        val candidates = ElevationBootstrap.agentBusCandidates(
            remembered = "192.168.2.61:39615",
            discovered = listOf("192.168.2.60:33629", "192.168.2.61:39615"),
        )

        assertEquals(listOf("192.168.2.60:33629", "192.168.2.61:39615"), candidates)
    }

    @Test
    fun `ensureAgentBusStream does not hold a method monitor across blocking work`() {
        val method = ElevationBootstrap::class.java.getDeclaredMethod(
            "ensureAgentBusStream",
            Context::class.java,
        )
        assertFalse(
            "ensureAgentBusStream must not serialize callers across mDNS or socket I/O",
            Modifier.isSynchronized(method.modifiers),
        )
    }
}
