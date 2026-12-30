package com.khyos.khy_os_client.bridge;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class OpenClawTokenValidatorTest {
    @Test
    public void acceptsModelsListShapeIncludingEmptyData() {
        assertEquals(OpenClawTokenValidator.Code.VALID,
                OpenClawTokenValidator.classifyResponse(200, "{\"object\":\"list\",\"data\":[]}").code);
        assertEquals(OpenClawTokenValidator.Code.VALID,
                OpenClawTokenValidator.classifyResponse(200, "{\"object\":\"list\",\"data\":[{\"id\":\"openclaw/default\"}]}").code);
    }

    @Test
    public void rejectsUnauthorizedAndForbidden() {
        assertEquals(OpenClawTokenValidator.Code.INVALID,
                OpenClawTokenValidator.classifyResponse(401, "{}").code);
        assertEquals(OpenClawTokenValidator.Code.INVALID,
                OpenClawTokenValidator.classifyResponse(403, "{}").code);
    }

    @Test
    public void unavailableForNetworkServerAndShapeFailures() {
        assertEquals(OpenClawTokenValidator.Code.UNAVAILABLE,
                OpenClawTokenValidator.classifyResponse(503, "{}").code);
        assertEquals(OpenClawTokenValidator.Code.UNAVAILABLE,
                OpenClawTokenValidator.classifyResponse(200, "not-json").code);
        assertEquals(OpenClawTokenValidator.Code.UNAVAILABLE,
                OpenClawTokenValidator.classifyResponse(200, "{\"object\":\"list\"}").code);
    }
}
