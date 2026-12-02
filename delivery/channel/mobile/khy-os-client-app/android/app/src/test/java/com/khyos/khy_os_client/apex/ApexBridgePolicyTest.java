package com.khyos.khy_os_client.apex;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.lang.reflect.InvocationTargetException;

public class ApexBridgePolicyTest {
    @Test
    public void hiddenApiDenialIsNotAnOrdinaryMissingCapability() {
        assertEquals(ApexHiddenApiGate.Status.HIDDEN_API_DENIED,
                ApexHiddenApiGate.classify(new SecurityException("Accessing hidden API")));
        InvocationTargetException wrapped = new InvocationTargetException(
                new SecurityException("Hidden API enforcement"));
        assertEquals(ApexHiddenApiGate.Status.HIDDEN_API_DENIED,
                ApexHiddenApiGate.classify(wrapped));
        assertEquals(ApexHiddenApiGate.Status.UNAVAILABLE,
                ApexHiddenApiGate.classify(new ClassNotFoundException("missing")));
    }

    @Test
    public void fallbackOnlyHandlesTransportFailures() {
        assertTrue(ApexFallback.shouldFallback(ApexHiddenApiGate.Status.HIDDEN_API_DENIED));
        assertTrue(ApexFallback.shouldFallback(ApexHiddenApiGate.Status.UNAVAILABLE));
        assertFalse(ApexFallback.shouldFallback(ApexHiddenApiGate.Status.AVAILABLE));
        assertTrue(ApexFallback.isTransportFailure(ApexFallback.unavailableError(
                ApexHiddenApiGate.Status.HIDDEN_API_DENIED)));
        assertTrue(ApexFallback.isTransportFailure(ApexFallback.ERROR_TIMEOUT));
        assertFalse(ApexFallback.isTransportFailure("读不到 Amoo 的窗口"));
        assertFalse(ApexFallback.isTransportFailure("aborted"));
    }

    @Test
    public void facadeExposesThePortedHostContract() {
        assertEquals(ApexHost.TARGET_CLASS, ApexBridge.class.getPackage().getName() + ".ApexTarget");
        assertEquals("com.khyos.khy_os_client.apex.ApexTarget", ApexHost.TARGET_CLASS);
        assertEquals("com.khyos.khy_os_client.apex.IApexCallback", ApexTarget.CALLBACK_DESCRIPTOR);
        assertEquals(1, ApexTarget.CALLBACK_TRANSACTION);
        assertFalse(ApexHost.TARGET_CLASS.contains("amoomitm"));
        assertFalse(ApexTarget.CALLBACK_DESCRIPTOR.contains("amoomitm"));
    }

    @Test
    public void sendSanitisationBoundsPathsAndLength() {
        String value = ApexHost.sanitiseForAmoo("/sdcard/Download/private.txt");
        assertEquals("[path]", value);
        StringBuilder longText = new StringBuilder();
        for (int i = 0; i < 1600; i++) longText.append('x');
        assertEquals(1500, ApexHost.sanitiseForAmoo(longText.toString()).length());
        assertEquals("", ApexHost.sanitiseForAmoo(null));
    }
}
