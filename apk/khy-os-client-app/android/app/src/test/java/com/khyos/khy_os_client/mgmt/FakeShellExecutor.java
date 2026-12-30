package com.khyos.khy_os_client.mgmt;

import java.util.ArrayList;
import java.util.List;

/** Test double for the uid-2000 sidecar; no Android or socket code. */
public final class FakeShellExecutor implements ShellExecutor {

    public interface Handler {
        Result handle(String command, String stdin);
    }

    private static final class Rule {
        final String needle;
        final boolean prefix;
        final Handler handler;

        Rule(String needle, boolean prefix, Handler handler) {
            this.needle = needle;
            this.prefix = prefix;
            this.handler = handler;
        }
    }

    public final List<String> commands = new ArrayList<>();
    public final List<String> inputCommands = new ArrayList<>();
    public final List<String> inputStdin = new ArrayList<>();
    public boolean available = true;
    public String unavailableCode = "needs_shell";
    public String unavailableError = "提权开关未开启";
    private final List<Rule> rules = new ArrayList<>();

    public FakeShellExecutor whenContains(String needle, Handler handler) {
        rules.add(new Rule(needle, false, handler));
        return this;
    }

    public FakeShellExecutor whenStartsWith(String prefix, Handler handler) {
        rules.add(new Rule(prefix, true, handler));
        return this;
    }

    @Override
    public Result exec(String command, int timeoutSec) {
        commands.add(command);
        return dispatch(command, null);
    }

    @Override
    public Result execWithInput(String command, String stdin, int timeoutSec) {
        commands.add(command);
        inputCommands.add(command);
        inputStdin.add(stdin == null ? "" : stdin);
        return dispatch(command, stdin == null ? "" : stdin);
    }

    private Result dispatch(String command, String stdin) {
        if (!available) {
            return Result.unavailable(unavailableCode, unavailableError);
        }
        for (Rule rule : rules) {
            if ((rule.prefix && command.startsWith(rule.needle))
                    || (!rule.prefix && command.contains(rule.needle))) {
                return rule.handler.handle(command, stdin);
            }
        }
        if ("id".equals(command)) {
            return Result.of(0, "uid=2000(shell) gid=2000(shell)\n", "", false);
        }
        if (command.startsWith("rm -f ")) {
            return Result.of(0, "", "", false);
        }
        return Result.of(0, "", "", false);
    }

    public boolean ran(String fragment) {
        for (String c : commands) {
            if (c.contains(fragment)) return true;
        }
        return false;
    }
}
