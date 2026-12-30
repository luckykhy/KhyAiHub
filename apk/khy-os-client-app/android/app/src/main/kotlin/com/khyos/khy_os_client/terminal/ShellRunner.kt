package com.khyos.khy_os_client.terminal

import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Base64
import java.util.concurrent.TimeUnit

/**
 * 以 App 自己的 uid 跑一条命令，一次性取回 stdout/stderr。
 *
 * 为什么单独成文件：shell（AI 与设备控制）和 terminalShell（人工终端）两条通道
 * 的**准入策略**不同，但**执行**方式完全一样。一份实现两处调用，免得两套读管道
 * 的代码各自漂移——尤其 stdout/stderr 必须并发抽干这件事，漏掉就是死锁。
 */
object ShellRunner {

    private class OutputPump(private val stream: java.io.InputStream) : Thread() {
        private val sink = ByteArrayOutputStream()
        private var failure: String? = null

        init {
            isDaemon = true
            name = "shell-runner-pump"
        }

        override fun run() {
            try {
                val buffer = ByteArray(8192)
                var n: Int
                while (stream.read(buffer).also { n = it } > 0) {
                    synchronized(sink) { sink.write(buffer, 0, n) }
                }
            } catch (e: Exception) {
                failure = e.message ?: e.javaClass.simpleName
            }
        }

        fun bytes(): ByteArray = synchronized(sink) { sink.toByteArray() }
        fun error(): String? = failure
    }

    /**
     * 跑一条命令。
     *
     * @param command 命令体。**不要**把工作目录拼进来（`cd x && cmd`）——命令体里
     *   出现 `&&` 会被控制符禁令整体拒绝；工作目录走 [cwd] 参数。
     * @param cwd 工作目录；为空或空白时用进程默认目录。
     * @param timeoutSec 超时秒数。
     */
    fun run(command: String, cwd: String?, timeoutSec: Int): Map<String, Any> {
        return try {
            val builder = ProcessBuilder("sh", "-c", command)
            if (!cwd.isNullOrBlank()) {
                builder.directory(File(cwd))
            }
            val p = builder.start()
            // stdout 与 stderr 必须**并发**按字节抽干：readLine 会吞掉原始换行，
            // 而先读一条管道会让子进程堵在另一条写满的管道上。
            val out = OutputPump(p.inputStream)
            val err = OutputPump(p.errorStream)
            out.start()
            err.start()
            val finished = p.waitFor(timeoutSec.toLong(), TimeUnit.SECONDS)
            if (!finished) {
                p.destroyForcibly()
            }
            out.join(1000)
            err.join(1000)
            val outIncomplete = out.isAlive
            val errIncomplete = err.isAlive
            val pumpError = listOfNotNull(out.error(), err.error()).joinToString("\n")
            val incomplete = outIncomplete || errIncomplete || pumpError.isNotEmpty()
            val code = if (finished) p.exitValue() else 124
            val outBytes = out.bytes()
            val errBytes = err.bytes()
            val outText = String(outBytes, Charsets.UTF_8)
            val errText = String(errBytes, Charsets.UTF_8)
            mapOf(
                "success" to (finished && code == 0 && !incomplete),
                "stdout" to outText,
                "stderr" to errText,
                "stdout_b64" to Base64.getEncoder().encodeToString(outBytes),
                "stderr_b64" to Base64.getEncoder().encodeToString(errBytes),
                "out" to outText,
                "err" to errText,
                "out_b64" to Base64.getEncoder().encodeToString(outBytes),
                "err_b64" to Base64.getEncoder().encodeToString(errBytes),
                "out_bytes" to outBytes.size,
                "err_bytes" to errBytes.size,
                "exitCode" to code,
                "timeout" to !finished,
                "timed_out" to !finished,
                "truncated" to incomplete,
                "error_stack" to pumpError,
            )
        } catch (e: Exception) {
            mapOf(
                "success" to false,
                "stdout" to "",
                "stderr" to (e.message ?: "unknown error"),
                "stdout_b64" to "",
                "stderr_b64" to Base64.getEncoder().encodeToString(
                    (e.message ?: "unknown error").toByteArray(Charsets.UTF_8)),
                "out" to "",
                "err" to (e.message ?: "unknown error"),
                "out_b64" to "",
                "err_b64" to Base64.getEncoder().encodeToString(
                    (e.message ?: "unknown error").toByteArray(Charsets.UTF_8)),
                "out_bytes" to 0,
                "err_bytes" to (e.message ?: "unknown error").toByteArray(Charsets.UTF_8).size,
                "exitCode" to -1,
                "timeout" to false,
                "timed_out" to false,
                "truncated" to false,
                "error_stack" to e.stackTraceToString(),
            )
        }
    }
}
