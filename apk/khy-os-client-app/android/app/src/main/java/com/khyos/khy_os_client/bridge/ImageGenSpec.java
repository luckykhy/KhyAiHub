package com.khyos.khy_os_client.bridge;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Locale;

/** Pure argument contract for the bridge image generator. */
public final class ImageGenSpec {
    public static final String DEFAULT_SAVE_DIR = "/sdcard/bridge-amoobridge/amoo-artifacts";
    public static final String DEFAULT_SIZE = "1024x1024";
    private static final int MAX_PROMPT_CHARS = 4000;

    private ImageGenSpec() {}

    public static final class Params {
        public final String prompt;
        public final String size;
        public final int n;
        public final String saveDir;

        Params(String prompt, String size, int n, String saveDir) {
            this.prompt = prompt;
            this.size = size;
            this.n = n;
            this.saveDir = saveDir;
        }

        public JSONObject toJson() throws JSONException {
            return new JSONObject()
                    .put("prompt", prompt)
                    .put("size", size)
                    .put("n", n)
                    .put("save_dir", saveDir);
        }
    }

    public static final class Result {
        public final Params params;
        public final String errorCode;
        public final String message;
        public final String fix;

        Result(Params params, String errorCode, String message, String fix) {
            this.params = params;
            this.errorCode = errorCode;
            this.message = message;
            this.fix = fix;
        }

        public boolean isOk() {
            return params != null;
        }
    }

    public static Result parse(JSONObject args) {
        if (args == null) return invalid("缺少参数对象", "传 {\"prompt\":\"一只猫\"} 后重试");
        Object promptValue = args.opt("prompt");
        if (!(promptValue instanceof String) || ((String) promptValue).trim().isEmpty()) {
            return invalid("prompt 必填且必须是字符串", "把图像描述放进 prompt，例如：一只坐在窗台上的猫");
        }
        String prompt = ((String) promptValue).trim();
        if (prompt.length() > MAX_PROMPT_CHARS) {
            return invalid("prompt 过长", "prompt 最多 " + MAX_PROMPT_CHARS + " 个字符，请缩短描述");
        }

        String size = DEFAULT_SIZE;
        if (args.has("size")) {
            Object sizeValue = args.opt("size");
            if (!(sizeValue instanceof String) || !validSize(((String) sizeValue).trim())) {
                return invalid("size 格式不正确", "size 使用 宽x高，例如 1024x1024，宽高范围 64..4096");
            }
            size = ((String) sizeValue).trim().toLowerCase(Locale.ROOT);
        }

        int n = 1;
        if (args.has("n")) {
            Object nValue = args.opt("n");
            if (!(nValue instanceof Number)) return invalid("n 必须是数字", "n 取 1 到 4 的整数");
            double raw = ((Number) nValue).doubleValue();
            if (Double.isNaN(raw) || Double.isInfinite(raw) || raw != Math.rint(raw) || raw < 1 || raw > 4) {
                return invalid("n 超出范围", "n 取 1 到 4 的整数");
            }
            n = (int) raw;
        }

        String saveDir = DEFAULT_SAVE_DIR;
        if (args.has("save_dir")) {
            Object dirValue = args.opt("save_dir");
            if (!(dirValue instanceof String)) return invalid("save_dir 必须是字符串", "save_dir 使用绝对路径，例如 /sdcard/bridge-amoobridge/amoo-artifacts");
            saveDir = ((String) dirValue).trim();
            if (!validSaveDir(saveDir)) {
                return invalid("save_dir 不是可写的绝对目录路径", "save_dir 使用 /sdcard 下的绝对目录，不要指向根目录或包含 ..");
            }
        }
        return new Result(new Params(prompt, size, n, saveDir), "", "", "");
    }

    private static boolean validSize(String value) {
        if (!value.matches("^[0-9]{2,4}x[0-9]{2,4}$")) return false;
        String[] parts = value.split("x");
        try {
            int width = Integer.parseInt(parts[0]);
            int height = Integer.parseInt(parts[1]);
            return width >= 64 && width <= 4096 && height >= 64 && height <= 4096;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static boolean validSaveDir(String value) {
        if (value.isEmpty() || value.indexOf('\0') >= 0) return false;
        boolean unixAbsolute = value.startsWith("/");
        boolean windowsAbsolute = value.matches("^[A-Za-z]:[\\\\/].*");
        if (!unixAbsolute && !windowsAbsolute) return false;
        if (value.equals("/") || value.contains("..")) return false;
        return value.length() <= 240;
    }

    private static Result invalid(String message, String fix) {
        return new Result(null, "invalid_arguments", message, fix);
    }
}
