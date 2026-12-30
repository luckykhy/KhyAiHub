package com.khyos.khy_os_client

/**
 * Sensitive-screen policy for screen_api. Kept pure so the same rules can be
 * unit-tested without Android frameworks and mirrored by the PC planner.
 */
object ScreenActionPolicy {
    private val SENSITIVE_PACKAGE_TOKENS = listOf(
        "bank", "banking", "pay", "payment", "wallet", "alipay", "unionpay",
        "psbc", "cmb", "icbc", "ccb", "abchina", "boc", "citic", "spdb",
        "cib", "pingan", "securities", "broker", "futures", "stock",
        "trading", "eastmoney", "guosen", "htsc", "citics", "swhysc", "10jqka",
    )
    private val CREDENTIAL_REGEX = Regex(
        "(?i)(password|passwd|pwd|passcode|otp|one[- ]?time|verification code|verify code|" +
            "authenticator|credit card|cvv|密码|验证码|校验码|动态码|口令|支付密码|交易密码)",
    )

    fun isSensitivePackage(pkg: String?): Boolean {
        val lower = (pkg ?: "").trim().lowercase()
        if (lower.isEmpty()) return false
        return SENSITIVE_PACKAGE_TOKENS.any { lower.contains(it) }
    }

    fun isCredentialText(vararg values: String?): Boolean {
        return values.any { value -> !value.isNullOrBlank() && CREDENTIAL_REGEX.containsMatchIn(value) }
    }

    fun isCredentialNode(
        text: String?,
        contentDescription: String?,
        viewId: String?,
        className: String?,
        password: Boolean,
        editable: Boolean,
    ): Boolean {
        if (password) return true
        val looksEditable = editable || (className ?: "").contains("EditText", ignoreCase = true)
        if (!looksEditable) return false
        return isCredentialText(text, contentDescription, viewId)
    }
}
