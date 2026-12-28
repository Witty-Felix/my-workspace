package com.zhenyou.workbench;

import android.app.Activity;
import android.app.ActivityOptions;
import android.app.KeyguardManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import org.json.JSONObject;

/**
 * 原生全屏到点提醒窗：在锁屏之上显示、息屏点亮、覆盖其他应用，三个动作与网页响铃卡完全一致。
 * 使用框架 Activity 与代码布局：App 进程被杀后由系统直接拉起，不加载 WebView，毫秒级上屏。
 */
public class AlarmActivity extends Activity {
    private TextView timeView;
    private TextView titleView;
    private TextView subView;
    private TextView moreView;
    private Button doneBtn;
    private MediaPlayer fallbackPlayer;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable serviceGuard = new Runnable() {
        @Override public void run() {
            // 兜底：若极端 ROM 拦截了前台服务启动，Activity 本身是前台可见界面，用本地循环 MediaPlayer 保证有声
            if (AlarmStore.getActiveRings(AlarmActivity.this).isEmpty()) return;
            if (!AlarmRingService.running || AlarmRingService.activePlayerNotRunning()) {
                ensureFallbackPlayer();
            }
        }
    };
    private final Runnable syncTick = new Runnable() {
        @Override public void run() {
            renderFromStore();
            handler.postDelayed(this, 1000L);
        }
    };

    /**
     * 带 Android 14/15 BAL 双端授权的 Activity PendingIntent。
     * 普通 context.startActivity 从 FGS 直拉必被 BAL_BLOCK；经 PendingIntent.send 且 creator/sender 双方
     * 声明 MODE_BACKGROUND_ACTIVITY_START_ALLOWED 才会被系统按闹钟提醒放行（Android 15 模拟器实测验证）。
     */
    public static PendingIntent buildOpenPendingIntent(Context ctx) {
        Intent it = new Intent(ctx, AlarmActivity.class);
        it.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        if (Build.VERSION.SDK_INT >= 34) {
            ActivityOptions creator = ActivityOptions.makeBasic()
                .setPendingIntentCreatorBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED);
            return PendingIntent.getActivity(ctx, 930001, it, flags, creator.toBundle());
        }
        return PendingIntent.getActivity(ctx, 930001, it, flags);
    }

    public static void launch(Context ctx) {
        PendingIntent pi = buildOpenPendingIntent(ctx);
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                ActivityOptions sender = ActivityOptions.makeBasic()
                    .setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED);
                pi.send(ctx, 0, null, null, null, null, sender.toBundle());
            } else {
                pi.send();
            }
            return;
        } catch (Exception ignored) {}
        try {
            Intent it = new Intent(ctx, AlarmActivity.class);
            it.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            ctx.startActivity(it);
        } catch (Exception ignored) {}
    }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setupLockScreenWindow(getWindow());
        buildUi();
        // 兜底：若服务未起，Activity 已是前台界面，从 Activity 启动前台服务必被允许
        AlarmRingService.ensureRinging(this);
        renderFromStore();
    }

    static void setupLockScreenWindow(Window w) {
        if (w == null) return;
        w.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
            | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
            | WindowManager.LayoutParams.FLAG_FULLSCREEN);
    }

    @Override protected void onResume() {
        super.onResume();
        applyLockScreenFlags();
        AlarmRingService.ensureRinging(this);
        renderFromStore();
        AlarmRingService.onAlarmWindowShown(this);
        handler.removeCallbacks(syncTick);
        handler.postDelayed(syncTick, 1000L);
        handler.removeCallbacks(serviceGuard);
        handler.postDelayed(serviceGuard, 600L);
    }

    @Override protected void onPause() {
        handler.removeCallbacks(syncTick);
        handler.removeCallbacks(serviceGuard);
        stopFallbackPlayer();
        super.onPause();
    }

    @Override public void onBackPressed() {
        // 与网页响铃卡 cancel 一致（ADR-0011）：返回等价「知道了」，绝不只关窗留铃声空响
        onAction(RingActions.ACTION_DISMISS);
    }

    @Override protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        stopFallbackPlayer();
        super.onDestroy();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        applyLockScreenFlags();
        renderFromStore();
        AlarmRingService.onAlarmWindowShown(this);
    }

    private void applyLockScreenFlags() {
        Window w = getWindow();
        setupLockScreenWindow(w);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }
        try {
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                km.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                    @Override public void onDismissSucceeded() {}
                    @Override public void onDismissError() {}
                });
            }
        } catch (Exception ignored) {}
    }

    private void ensureFallbackPlayer() {
        if (fallbackPlayer != null) return;
        try {
            MediaPlayer mp = AlarmRingService.playerSupplierForTest != null ? AlarmRingService.playerSupplierForTest.get() : new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build());
            mp.setDataSource(this, Uri.parse(ContentResolver.SCHEME_ANDROID_RESOURCE + "://" + getPackageName() + "/" + R.raw.wb_ringtone));
            mp.setLooping(true);
            mp.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            mp.prepare();
            mp.start();
            fallbackPlayer = mp;
        } catch (Exception ignored) {}
    }

    private void stopFallbackPlayer() {
        if (fallbackPlayer == null) return;
        try { if (fallbackPlayer.isPlaying()) fallbackPlayer.stop(); } catch (Exception ignored) {}
        try { fallbackPlayer.release(); } catch (Exception ignored) {}
        fallbackPlayer = null;
    }

    MediaPlayer debugFallbackPlayer() { return fallbackPlayer; }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setId(R.id.alarm_root);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        root.setBackgroundColor(Color.rgb(0xF5, 0xF3, 0xEC));
        int pad = dp(28);
        root.setPadding(pad, dp(48), pad, pad);

        TextView kicker = new TextView(this);
        kicker.setText("⏰ 闹钟时间到");
        kicker.setTextSize(18f);
        kicker.setTextColor(Color.rgb(0x8A, 0x6D, 0x00));
        root.addView(kicker);

        timeView = new TextView(this);
        timeView.setId(R.id.alarm_time);
        timeView.setTextSize(64f);
        timeView.setTypeface(Typeface.DEFAULT_BOLD);
        timeView.setTextColor(Color.rgb(0x22, 0x22, 0x20));
        LinearLayout.LayoutParams tp = new LinearLayout.LayoutParams(-2, -2);
        tp.topMargin = dp(10);
        root.addView(timeView, tp);

        titleView = new TextView(this);
        titleView.setId(R.id.alarm_title);
        titleView.setTextSize(26f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setGravity(Gravity.CENTER);
        titleView.setTextColor(Color.rgb(0x22, 0x22, 0x20));
        LinearLayout.LayoutParams titleP = new LinearLayout.LayoutParams(-1, -2);
        titleP.topMargin = dp(14);
        root.addView(titleView, titleP);

        subView = new TextView(this);
        subView.setId(R.id.alarm_sub);
        subView.setTextSize(16f);
        subView.setGravity(Gravity.CENTER);
        subView.setTextColor(Color.rgb(0x66, 0x64, 0x5E));
        LinearLayout.LayoutParams subP = new LinearLayout.LayoutParams(-1, -2);
        subP.topMargin = dp(10);
        root.addView(subView, subP);

        moreView = new TextView(this);
        moreView.setId(R.id.alarm_more);
        moreView.setTextSize(14f);
        moreView.setGravity(Gravity.CENTER);
        moreView.setTextColor(Color.rgb(0x8A, 0x6D, 0x00));
        LinearLayout.LayoutParams moreP = new LinearLayout.LayoutParams(-1, -2);
        moreP.topMargin = dp(10);
        root.addView(moreView, moreP);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rowP = new LinearLayout.LayoutParams(-1, -2);
        rowP.topMargin = dp(36);
        root.addView(btnRow, rowP);

        Button snoozeBtn = new Button(this);
        snoozeBtn.setId(R.id.alarm_snooze);
        snoozeBtn.setText("10 分钟后再响");
        snoozeBtn.setTextSize(16f);
        snoozeBtn.setBackground(roundedBg("#EAE7DD", "#C9C4B5"));
        LinearLayout.LayoutParams sP = new LinearLayout.LayoutParams(0, dp(54), 1f);
        sP.rightMargin = dp(8);
        btnRow.addView(snoozeBtn, sP);

        Button okBtn = new Button(this);
        okBtn.setId(R.id.alarm_ok);
        okBtn.setText("知道了");
        okBtn.setTextSize(17f);
        okBtn.setTypeface(Typeface.DEFAULT_BOLD);
        okBtn.setTextColor(Color.rgb(0x1E, 0x1E, 0x1C));
        okBtn.setBackground(roundedBg("#F5C518", "#D9AE00"));
        LinearLayout.LayoutParams okP = new LinearLayout.LayoutParams(0, dp(54), 1f);
        okP.leftMargin = dp(8);
        btnRow.addView(okBtn, okP);

        doneBtn = new Button(this);
        doneBtn.setId(R.id.alarm_done);
        doneBtn.setText("✓ 顺手划掉完成");
        doneBtn.setTextSize(16f);
        doneBtn.setBackground(roundedBg("#FFFFFF", "#C9C4B5"));
        LinearLayout.LayoutParams dP = new LinearLayout.LayoutParams(-1, dp(52));
        dP.topMargin = dp(14);
        root.addView(doneBtn, dP);

        snoozeBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onAction(RingActions.ACTION_SNOOZE); }
        });
        okBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onAction(RingActions.ACTION_DISMISS); }
        });
        doneBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { onAction(RingActions.ACTION_DONE); }
        });

        setContentView(root);
    }

    private GradientDrawable roundedBg(String fill, String stroke) {
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(Color.parseColor(fill));
        gd.setStroke(dp(1), Color.parseColor(stroke));
        gd.setCornerRadius(dp(12));
        return gd;
    }

    void onAction(String action) {
        List<JSONObject> active = AlarmStore.getActiveRings(this);
        String ikey = active.isEmpty() ? null : AlarmStore.str(active.get(0), "ikey", "");
        if (RingActions.ACTION_SNOOZE.equals(action)) {
            Toast.makeText(this, "已推迟 10 分钟再响", Toast.LENGTH_SHORT).show();
        } else if (RingActions.ACTION_DONE.equals(action)) {
            Toast.makeText(this, "已划掉完成", Toast.LENGTH_SHORT).show();
        }
        RingActions.execute(this, action, ikey, false);
        if (AlarmStore.getActiveRings(this).isEmpty()) {
            stopFallbackPlayer();
            finish();
        } else {
            renderFromStore();
        }
    }

    private static void setTextIfChanged(TextView tv, String value) {
        if (!value.contentEquals(tv.getText())) tv.setText(value);
    }

    void renderFromStore() {
        List<JSONObject> active = AlarmStore.getActiveRings(this);
        if (active.isEmpty()) {
            stopFallbackPlayer();
            if (!isFinishing()) finish();
            return;
        }
        JSONObject r = active.get(0);
        String timeText = AlarmStore.str(r, "timeText", "");
        if (timeText.isEmpty()) timeText = new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date());
        setTextIfChanged(timeView, timeText);
        setTextIfChanged(titleView, AlarmStore.str(r, "title", "工作台提醒"));
        String sub = AlarmStore.str(r, "sub", "到点提醒");
        String note = r.optString("note", "");
        setTextIfChanged(subView, sub + (note == null || note.isEmpty() ? "" : " · " + note));
        setTextIfChanged(moreView, active.size() > 1 ? "还有 " + (active.size() - 1) + " 条提醒，处理完这条接着看" : "");
        doneBtn.setVisibility("test".equals(r.optString("kind", "")) ? View.GONE : View.VISIBLE);
    }
}
