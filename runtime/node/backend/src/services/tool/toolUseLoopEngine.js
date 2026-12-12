"use strict";
async function runEnginePath(ctx) {
  const engine = new ctx.ToolExecutionEngine({
    hookSystem: ctx.hookSys,
    loopDetector: ctx.loopDetector,
    traceAudit: ctx.traceAudit,
    execApproval: ctx._execApproval,
    executedCallKeys: ctx.executedCallKeys,
    fileReadHashes: ctx.fileReadHashes,
    traceSessionId: ctx.traceSessionId,
    diagTraceId: ctx.diagTraceId,
    requestId: ctx.requestId,
    userMessage: ctx.originalUserMessage,
    iteration: ctx.iteration,
    onToolCall: ctx._onToolCallOnce,
    onToolResult: ctx.onToolResult,
    onControlRequest: ctx.onControlRequest,
    streamingExecutor: ctx._streamingExec
  });
  if (ctx.onParallelBatch) {
    // Notify if there are parallel-eligible calls
    const safeCalls = ctx.toolCalls.filter(c => !c.legacy);
    if (safeCalls.length >= 2) {
      ctx.onParallelBatch(safeCalls, ctx.iteration);
    }
  }
  const engineResults = await engine.executeBatch(ctx.toolCalls);
  ctx.totalToolCalls += engineResults.length;
  for (const er of engineResults) {
    ctx.toolResults.push(er);
    ctx.toolCallLog.push({
      iteration: ctx.iteration,
      tool: er.tool,
      params: er.params,
      result: er.result,
      elapsed: er.elapsed || 0
    });

    // Auto-verify: write_file failed → read file to check state
    if (er.result && !er.result.success && (er.tool === 'write_file' || er.tool === 'writeFile') && er.params?.path) {
      try {
        const toolCalling = require('./toolCalling');
        const verifyResult = await toolCalling.executeTool('read_file', {
          path: er.params.path
        });
        if (verifyResult && verifyResult.success) {
          ctx.toolResults.push({
            tool: 'read_file',
            params: {
              path: er.params.path
            },
            result: verifyResult,
            elapsed: 0,
            _autoVerify: true
          });
          ctx.toolCallLog.push({
            iteration: ctx.iteration,
            tool: 'read_file',
            params: {
              path: er.params.path
            },
            result: verifyResult,
            elapsed: 0,
            _autoVerify: true
          });
        }
      } catch {
        /* best-effort */
      }
    }

    // Auto-recovery: editFile failed → inject hint + auto-read
    if (er.result && !er.result.success && (er.tool === 'editFile' || er.tool === 'edit_file' || er.tool === 'edit')) {
      const errMsg = String(er.result.error?.message || er.result.error || '');
      const filePath = er.params?.file_path || er.params?.filePath || er.params?.path;
      let hint = '';
      if (errMsg.includes('not found in')) {
        hint = `Edit failed: old_string was not found in the file. Use read_file to see the current content of ${filePath || 'the file'}, then retry with the exact text.`;
      } else if (/appears.*times/.test(errMsg)) {
        hint = 'Edit failed: old_string matches multiple locations. Include more surrounding context lines in old_string to make it unique, or use replace_all: true.';
      } else if (errMsg.includes('ENOENT') || errMsg.includes('File not found')) {
        hint = `Edit failed: file ${filePath || ''} does not exist. Check the path with glob, then retry.`;
      }
      if (hint) {
        er.result.hint = hint;
      }
      if (errMsg.includes('not found in') && filePath) {
        try {
          const toolCalling = require('./toolCalling');
          const vr = await toolCalling.executeTool('read_file', {
            path: filePath
          });
          if (vr && vr.success) {
            ctx.toolResults.push({
              tool: 'read_file',
              params: {
                path: filePath
              },
              result: vr,
              elapsed: 0,
              _autoVerify: true
            });
            ctx.toolCallLog.push({
              iteration: ctx.iteration,
              tool: 'read_file',
              params: {
                path: filePath
              },
              result: vr,
              elapsed: 0,
              _autoVerify: true
            });
          }
        } catch {
          /* best-effort */
        }
      }
    }

    // Update content-fingerprint after successful edit/write
    if (er.result?.success && /^(editFile|edit_file|edit|write_file|writeFile)$/i.test(er.tool)) {
      const fp = er.params?.file_path || er.params?.filePath || er.params?.path;
      if (fp) {
        try {
          const abs = ctx.path.resolve(process.env.KHYQUANT_CWD || process.cwd(), fp);
          const hash = ctx._fileContentHash(abs);
          if (hash) {
            ctx.fileReadHashes.set(abs, {
              hash,
              mtime: null,
              size: null
            });
          }
        } catch {
          /* best-effort */
        }
      }
    }

    // If user denied the tool, try other methods first; only stop (with an
    // honest required-permission message) once alternatives are exhausted.
    if (er.result && er.result.denied) {
      const _df = ctx._handleDenyFallback(er.tool, er.params, er.result);
      if (_df.stop) {
        return {
          __loopControl: "return",
          value: ctx._finalExit('deny-fallback-stop', false, {
            finalResponse: ctx._stripToolCalls(ctx.aiResult.reply) + `\n\n${_df.message != null ? _df.message : ctx.chalk.yellow('⚠ Tool execution denied by user, stopping.')}`,
            toolCallLog: ctx.toolCallLog,
            iterations: ctx.iteration,
            provider: ctx.aiResult.provider,
            stopped: true
          })
        };
      }
      // _df.stop === false: 引导已注入 er.result.hint, 不 return, 继续循环让模型换方法。
    }

    // Execution plan progress tracking
    if (ctx.executionPlan && ctx.executionPlan.steps.length > 0 && ctx.onPlanProgress) {
      const stepIdx = ctx._matchToolCallToStep(er.tool, er.params, ctx.executionPlan);
      if (stepIdx >= 0) {
        const status = er.result?.success ? 'completed' : 'failed';
        ctx.onPlanProgress(stepIdx, status);
        ctx.executionPlan.steps[stepIdx].status = status;
        if (status === 'completed' && stepIdx >= ctx.currentPlanStep) {
          ctx.currentPlanStep = stepIdx + 1;
          if (ctx.currentPlanStep < ctx.executionPlan.steps.length) {
            ctx.onPlanProgress(ctx.currentPlanStep, 'in_progress');
          }
        }
      }
    }
  }
  // s04: 引擎内 PostToolUse 若请求优雅停机，把标志冒泡回主循环，
  // 由 while 顶部的早退 return 干净收尾（与默认路径同形态）。
  if (engine._hookStopRequested) {
    ctx._hookStopRequested = true;
    ctx._hookStopReason = engine._hookStopReason || '';
  }
  return {
    __loopControl: null
  };
}

module.exports = { runEnginePath };
