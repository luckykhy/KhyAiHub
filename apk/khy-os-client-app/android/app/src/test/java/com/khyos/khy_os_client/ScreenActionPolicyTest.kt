package com.khyos.khy_os_client

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenActionPolicyTest {
    @Test
    fun sensitivePackagesCoverPaymentBankAndBrokerApps() {
        assertTrue(ScreenActionPolicy.isSensitivePackage("com.alipay.android.phone.mrchat"))
        assertTrue(ScreenActionPolicy.isSensitivePackage("com.icbc"))
        assertTrue(ScreenActionPolicy.isSensitivePackage("com.htsc.mdc.insight"))
        assertTrue(ScreenActionPolicy.isSensitivePackage("com.eastmoney.android.berlin"))
        assertFalse(ScreenActionPolicy.isSensitivePackage("com.android.settings"))
        assertFalse(ScreenActionPolicy.isSensitivePackage("com.tencent.mm"))
        assertFalse(ScreenActionPolicy.isSensitivePackage(""))
    }

    @Test
    fun credentialNodesRequirePasswordOrEditableCredentialText() {
        assertTrue(
            ScreenActionPolicy.isCredentialNode(
                "", "", "", "android.widget.EditText", password = true, editable = true,
            ),
        )
        assertTrue(
            ScreenActionPolicy.isCredentialNode(
                "请输入验证码", "", "verification_code", "android.widget.EditText",
                password = false, editable = true,
            ),
        )
        assertTrue(
            ScreenActionPolicy.isCredentialNode(
                "", "Password", "com.app:id/pwd", "android.view.View",
                password = false, editable = true,
            ),
        )
        assertFalse(
            ScreenActionPolicy.isCredentialNode(
                "验证码", "", "btn_send", "android.widget.Button",
                password = false, editable = false,
            ),
        )
        assertFalse(
            ScreenActionPolicy.isCredentialNode(
                "Wi-Fi", "", "", "android.widget.EditText",
                password = false, editable = true,
            ),
        )
    }

    @Test
    fun credentialOcrTextMatchesChineseAndEnglish() {
        assertTrue(ScreenActionPolicy.isCredentialText("输入支付密码"))
        assertTrue(ScreenActionPolicy.isCredentialText("Verification Code"))
        assertTrue(ScreenActionPolicy.isCredentialText("请输入验证码"))
        assertFalse(ScreenActionPolicy.isCredentialText("无线网络"))
        assertFalse(ScreenActionPolicy.isCredentialText(""))
    }
}
