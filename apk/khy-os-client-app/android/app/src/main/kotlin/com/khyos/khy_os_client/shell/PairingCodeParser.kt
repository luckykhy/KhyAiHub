package com.khyos.khy_os_client.shell

/** Extracts the one-time code from the system wireless-debugging pairing dialog. */
object PairingCodeParser {
    private val CODE = Regex("(?<!\\d)(\\d{6})(?!\\d)")
    private val SPACED_CODE = Regex("(?<!\\d)(\\d(?:[ -]\\d){5})(?!\\d)")
    private val GROUPED_CODE = Regex("(?<!\\d)(\\d{3})\\s+(\\d{3})(?!\\d)")
    private val LABEL = Regex("配对码|配对編碼|pairing\\s*code", RegexOption.IGNORE_CASE)

    fun parse(texts: List<String>): String? {
        if (texts.none { LABEL.containsMatchIn(it) }) return null
        for (text in texts) {
            val exact = text.trim()
            if (CODE.matches(exact)) return exact
            val compact = text.filter(Char::isDigit)
            if (compact.length == 6) return compact
        }
        for (text in texts) {
            val spaced = SPACED_CODE.find(text) ?: continue
            return spaced.groupValues[1].filter(Char::isDigit)
        }
        val singleDigits = texts.mapNotNull { text ->
            text.trim().takeIf { it.length == 1 && it[0].isDigit() }
        }
        if (singleDigits.size >= 6) return singleDigits.take(6).joinToString("")
        val joined = texts.joinToString(" ")
        GROUPED_CODE.find(joined)?.let {
            return it.groupValues[1] + it.groupValues[2]
        }
        SPACED_CODE.find(joined)?.let {
            return it.groupValues[1].filter(Char::isDigit)
        }
        for (text in texts) {
            val match = CODE.find(text) ?: continue
            return match.groupValues[1]
        }
        return null
    }
}
