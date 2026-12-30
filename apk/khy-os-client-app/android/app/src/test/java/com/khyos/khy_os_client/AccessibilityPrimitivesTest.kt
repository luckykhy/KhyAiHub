package com.khyos.khy_os_client

import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Paths
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AccessibilityPrimitivesTest {
    @Test
    fun unknownNodeActionIsRejectedBeforeDispatch() {
        val result = AccessibilityPrimitives.nodeAction(null, request("click"))

        assertEquals("invalid_action", result["code"])
        assertEquals(false, result["accepted"])
        assertEquals(false, result["dispatchMayHaveOccurred"])
    }

    @Test
    fun supportedNodeActionsPreserveServiceUnavailableEvidence() {
        for (action in listOf("scroll_forward", "scroll_backward", "long_click")) {
            val result = AccessibilityPrimitives.nodeAction(null, request(action))

            assertEquals(action, result["action"])
            assertEquals("service_unavailable", result["code"])
            assertEquals(false, result["accepted"])
            assertEquals(false, result["dispatchMayHaveOccurred"])
        }
    }

    @Test
    fun malformedFingerprintIsRejectedBeforeDispatch() {
        val result = AccessibilityPrimitives.nodeAction(
            null,
            request("scroll_forward").copy(fingerprint = "not-a-fingerprint"),
        )

        assertEquals("invalid_fingerprint", result["code"])
        assertEquals(false, result["dispatchMayHaveOccurred"])
    }

    @Test
    fun snapshotExportsStructuredNodeSemantics() {
        val source = readSource("src/main/kotlin/com/khyos/khy_os_client/AccessibilityPrimitives.kt")
        val fields = listOf(
            "scrollable",
            "longClickable",
            "selected",
            "checkable",
            "checked",
            "focusable",
            "password",
        )

        for (field in fields) {
            assertTrue("snapshot nodeMap must export $field",
                source.contains("\"$field\" to semantics.$field"))
        }
    }

    @Test
    fun generationEventsAreHandledAndDeclared() {
        val service = readSource("src/main/kotlin/com/khyos/khy_os_client/KhyAccessibilityService.kt")
        val config = readSource("src/main/res/xml/accessibility_service_config.xml")
        val events = listOf(
            "TYPE_VIEW_LONG_CLICKED" to "typeViewLongClicked",
            "TYPE_VIEW_SELECTED" to "typeViewSelected",
            "TYPE_VIEW_FOCUSED" to "typeViewFocused",
            "TYPE_VIEW_ACCESSIBILITY_FOCUSED" to "typeViewAccessibilityFocused",
            "TYPE_WINDOWS_CHANGED" to "typeWindowsChanged",
        )

        for ((constant, xmlName) in events) {
            assertTrue("service must handle $constant", service.contains("AccessibilityEvent.$constant"))
            assertTrue("service config must declare $xmlName", config.contains(xmlName))
        }
    }

    @Test
    fun acceptedSetTextAlwaysPreservesDispatchEvidence() {
        val source = readSource("src/main/kotlin/com/khyos/khy_os_client/AccessibilityPrimitives.kt")

        assertTrue(source.contains("\"dispatchMayHaveOccurred\" to (dispatchMayHaveOccurred || (accepted && !verified))"))
        assertTrue(source.contains("Failure(\"action_rejected\", \"系统拒绝了写入操作\")"))
    }

    @Test
    fun nativeChannelExposesStructuredNodeAction() {
        val source = readSource("src/main/kotlin/com/khyos/khy_os_client/MainActivity.kt")

        assertTrue(source.contains("\"a11yNodeAction\" -> a11yNodeAction(call, result)"))
        assertTrue(source.contains("AccessibilityPrimitives.NodeActionRequest("))
        assertTrue(source.contains("AccessibilityPrimitives.nodeAction("))
    }

    private fun request(action: String) = AccessibilityPrimitives.NodeActionRequest(
        generation = 1L,
        windowId = 1,
        packageName = "com.example.app",
        nodeId = "r",
        fingerprint = "0".repeat(64),
        action = action,
        displayId = 0,
    )

    private fun readSource(name: String): String {
        val path = Paths.get(System.getProperty("user.dir", "."), name)
        return String(Files.readAllBytes(path), StandardCharsets.UTF_8)
    }
}
