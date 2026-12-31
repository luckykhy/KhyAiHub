package com.khyos.khy_os_client.bridge;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextPaint;
import android.text.StaticLayout;
import android.text.Layout;
import android.util.LruCache;
import android.view.MotionEvent;
import android.view.View;

import java.io.IOException;

public final class PetOverlayView extends View {
    public interface Host {
        void movePet(int dx, int dy);
        void openApp();
        void hidePet();
        void showMenu();
    }

    private static final long LONG_PRESS_MS = 550L;
    private final Host host;
    private final Paint petPaint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
    private final Paint bubblePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint textPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final LruCache<String, Bitmap> bitmaps = new LruCache<String, Bitmap>(10) {
        @Override protected int sizeOf(String key, Bitmap value) {
            return value.getByteCount();
        }
    };
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final RectF bubbleRect = new RectF();

    private PetPolicy.Decision decision = new PetPolicy.Decision(
            PetPolicy.Mood.IDLE, PetPolicy.Mood.IDLE.asset, "Khy 桌宠待命中");
    private ValueAnimator animator;
    private float phase;
    private float downX;
    private float downY;
    private boolean moved;
    private boolean longPressTriggered;
    private final Runnable longPress = new Runnable() {
        @Override public void run() {
            if (!moved && host != null) {
                longPressTriggered = true;
                host.showMenu();
            }
        }
    };

    public PetOverlayView(Context context, Host host) {
        super(context);
        this.host = host;
        float density = getResources().getDisplayMetrics().density;
        bubblePaint.setColor(0xF22B2118);
        textPaint.setColor(0xFFFFFFFF);
        textPaint.setTextSize(12 * density);
        textPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.NORMAL));
        setContentDescription("KhyAiHub 系统桌宠，可拖动，点按查看状态，长按打开菜单");
        setClickable(true);
        setFocusable(false);
    }

    public void setDecision(PetPolicy.Decision next) {
        if (next == null) return;
        boolean changed = !decision.asset.equals(next.asset);
        decision = next;
        if (changed) {
            phase = 0f;
            if (animator != null) animator.cancel();
            startAnimation();
        }
        invalidate();
    }

    @Override protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        startAnimation();
    }

    @Override protected void onDetachedFromWindow() {
        handler.removeCallbacks(longPress);
        if (animator != null) animator.cancel();
        animator = null;
        bitmaps.evictAll();
        super.onDetachedFromWindow();
    }

    private void startAnimation() {
        float animationScale = 1f;
        try {
            animationScale = Settings.Global.getFloat(
                    getContext().getContentResolver(),
                    Settings.Global.ANIMATOR_DURATION_SCALE, 1f);
        } catch (Throwable ignored) {
        }
        if (animator != null || animationScale <= 0f) return;
        long duration = decision.mood == PetPolicy.Mood.WORKING ? 520L : 1500L;
        animator = ValueAnimator.ofFloat(0f, 1f);
        animator.setDuration(duration);
        animator.setRepeatCount(ValueAnimator.INFINITE);
        animator.addUpdateListener(a -> {
            phase = (float) a.getAnimatedValue();
            invalidate();
        });
        animator.start();
    }

    @Override protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        drawBubble(canvas);
        drawPet(canvas);
    }

    private void drawBubble(Canvas canvas) {
        String text = decision.bubble == null ? "" : decision.bubble.trim();
        if (text.isEmpty()) return;
        float density = getResources().getDisplayMetrics().density;
        float pad = 9 * density;
        float maxWidth = getWidth() - pad * 2;
        StaticLayout layout = StaticLayout.Builder.obtain(text, 0, text.length(), textPaint, (int) maxWidth)
                .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                .setLineSpacing(0f, 1f)
                .setIncludePad(false)
                .build();
        float width = Math.min(maxWidth, layout.getLineWidth(0));
        for (int i = 1; i < layout.getLineCount(); i++) width = Math.max(width, layout.getLineWidth(i));
        width += pad * 2;
        float height = layout.getHeight() + pad * 2;
        float left = (getWidth() - width) / 2f;
        float top = 2 * density;
        bubbleRect.set(left, top, left + width, top + height);
        canvas.drawRoundRect(bubbleRect, 12 * density, 12 * density, bubblePaint);
        canvas.save();
        canvas.translate(left + pad, top + pad);
        layout.draw(canvas);
        canvas.restore();
    }

    private void drawPet(Canvas canvas) {
        Bitmap bitmap = bitmap(decision.asset);
        if (bitmap == null) return;
        float density = getResources().getDisplayMetrics().density;
        float size = Math.min(getWidth(), getHeight() - 54 * density) * 0.92f;
        float bob = (float) (Math.sin(phase * Math.PI * 2) * 3 * density);
        float scale = 1f;
        float angle = 0f;
        if (decision.mood == PetPolicy.Mood.WORKING) {
            angle = (float) (Math.sin(phase * Math.PI * 2) * 2.0);
            bob *= 1.8f;
        } else if (decision.mood == PetPolicy.Mood.APPROVAL) {
            scale = 1f + (float) (Math.sin(phase * Math.PI * 2) * 0.035);
        } else if (decision.mood == PetPolicy.Mood.SUCCESS) {
            bob = (float) (-Math.abs(Math.sin(phase * Math.PI * 2)) * 7 * density);
        }
        float cx = getWidth() / 2f;
        float cy = getHeight() - size / 2f - 5 * density + bob;
        canvas.save();
        canvas.rotate(angle, cx, cy);
        canvas.scale(scale, scale, cx, cy);
        canvas.drawBitmap(bitmap, null,
                new RectF(cx - size / 2f, cy - size / 2f, cx + size / 2f, cy + size / 2f),
                petPaint);
        canvas.restore();
    }

    private Bitmap bitmap(String name) {
        if (name == null || name.isEmpty()) return null;
        Bitmap cached = bitmaps.get(name);
        if (cached != null) return cached;
        try {
            Bitmap decoded = BitmapFactory.decodeStream(
                    getContext().getAssets().open("brand/pet/amoo/" + name + ".webp"));
            if (decoded != null) bitmaps.put(name, decoded);
            return decoded;
        } catch (IOException | RuntimeException ignored) {
            return null;
        }
    }

    @Override public boolean onTouchEvent(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = event.getRawX();
                downY = event.getRawY();
                moved = false;
                longPressTriggered = false;
                handler.postDelayed(longPress, LONG_PRESS_MS);
                return true;
            case MotionEvent.ACTION_MOVE:
                if (Math.hypot(event.getRawX() - downX, event.getRawY() - downY) > 6 * getResources().getDisplayMetrics().density) {
                    moved = true;
                    handler.removeCallbacks(longPress);
                }
                if (moved && host != null) {
                    host.movePet((int) (event.getRawX() - downX), (int) (event.getRawY() - downY));
                    downX = event.getRawX();
                    downY = event.getRawY();
                }
                return true;
            case MotionEvent.ACTION_UP:
                handler.removeCallbacks(longPress);
                if (!moved && !longPressTriggered && host != null) host.openApp();
                return true;
            case MotionEvent.ACTION_CANCEL:
                handler.removeCallbacks(longPress);
                return true;
            default:
                return super.onTouchEvent(event);
        }
    }
}
