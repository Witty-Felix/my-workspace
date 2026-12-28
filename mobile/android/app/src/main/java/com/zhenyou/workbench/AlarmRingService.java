package com.zhenyou.workbench;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import androidx.core.app.NotificationCompat;
import java.util.List;
import org.json.JSONObject;

/**
 * 到点持续响铃前台服务：MediaPlayer(USAGE_ALARM + setLooping(true)) 无限循环 + 循环震动，直到用户主动处理。
 * 通知解耦（Android 15 模拟器实证）：
 * - FGS 常驻通知走 IMPORTANCE_LOW 渠道，绝不弹悬浮横幅遮挡界面，只安静留通知栏（含快捷按钮）；
 * - FSI 全屏拉起通知单独走 HIGH 渠道（带短震动使 isNoisy=true），只在非前台显示时发出；
 *   一旦 AlarmActivity 显示到前台即撤掉 FSI 通知（Activity 已启动不受影响），悬浮横幅立刻消失不挡时间。
 * MediaPlayer 创建/释放/停止全部在主线程执行。
 */
public class AlarmRingService extends Service {
    public static final int FG_NOTIF_ID = 900001;    // 前台服务常驻通知（LOW 渠道）
    public static final int FSI_NOTIF_ID = 900003;   // 全屏拉起提醒通知（HIGH 渠道，窗口出现后撤销）

    public static final String ACTION_START = "com.zhenyou.workbench.action.START_RING";
    public static final String ACTION_ENSURE = "com.zhenyou.workbench.action.ENSURE_RING";
    public static final String EXTRA_RING_JSON = "ring_json";

    static volatile boolean running = false;
    private static AlarmRingService activeInstance = null;
    // 包内测试注入点：默认 null 用真 MediaPlayer；JVM 测试注入纯状态机避免 ShadowMediaPlayer 自排消息干扰虚拟时钟
    static java.util.function.Supplier<MediaPlayer> playerSupplierForTest = null;

    private MediaPlayer player;
    private Vibrator vibrator;
    private PowerManager.WakeLock wakeLock;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private long lastRestartAtMs = -1L;

    @Override public void onCreate() {
        super.onCreate();
        AlarmScheduler.ensureChannel(this);
    }

    /** App 主界面真正可见（Activity 处于 started 状态且屏幕处于交互亮屏态） */
    public static boolean isMainAppVisible(Context ctx) {
        if (!MainActivity.isForegroundVisible) return false;
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            if (pm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT_WATCH) return pm.isInteractive();
        } catch (Exception ignored) {}
        return true;
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? "" : (intent.getAction() == null ? "" : intent.getAction());

        if (ACTION_START.equals(action) && intent != null) {
            String raw = intent.getStringExtra(EXTRA_RING_JSON);
            if (raw != null) {
                try { AlarmStore.addActiveRing(this, new JSONObject(raw)); } catch (Exception ignored) {}
            }
        }

        List<JSONObject> active = AlarmStore.getActiveRings(this);
        if (active.isEmpty()) {
            stopRingSelf();
            return START_NOT_STICKY;
        }

        running = true;
        activeInstance = this;
        acquireWakeLock();
        startForegroundCompat(active);
        startSoundIfNeeded();
        startVibrateIfNeeded();

        WBAlarmPlugin.emitRingState(this);

        if (!isMainAppVisible(this)) {
            postFsiNotification(active);
            // 同时直接经带 BAL 授权的 PendingIntent 拉起（有悬浮窗/后台弹出权限时立即弹窗；否则由 FSI 兜底拉起）
            AlarmActivity.launch(this);
        } else {
            cancelFsiNotification(this);
        }
        return START_STICKY;
    }

    /** 前台转后台（MainActivity.onStop）：立即拉起原生窗并发出 FSI 通知兜底 */
    public static void promoteToBackground(Context ctx) {
        List<JSONObject> active = AlarmStore.getActiveRings(ctx);
        if (active.isEmpty()) return;
        AlarmRingService inst = activeInstance;
        if (inst != null && running) {
            inst.runOnMain(() -> inst.postFsiNotification(AlarmStore.getActiveRings(inst)));
        } else {
            ensureRinging(ctx);
        }
        AlarmActivity.launch(ctx);
    }

    private static int fsiCancelSeq = 0;

    /** AlarmActivity 打开/新意图显示时调用：撤销 FSI 提醒通知（含延迟再撤一次防晚到横幅，序号守卫防误撤更新的 FSI） */
    public static void onAlarmWindowShown(Context ctx) {
        final int seq = ++fsiCancelSeq;
        cancelFsiNotification(ctx);
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            if (seq == fsiCancelSeq) cancelFsiNotification(ctx);
        }, 450L);
    }

    private static void cancelFsiNotification(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(FSI_NOTIF_ID);
        } catch (Exception ignored) {}
    }

    private void postFsiNotification(List<JSONObject> active) {
        if (active.isEmpty() || isMainAppVisible(this)) return;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(FSI_NOTIF_ID, buildFsiNotification(active.get(0)));
        } catch (Exception ignored) {}
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) return;
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wb:alarm:ring");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Exception ignored) {}
    }

    private void startForegroundCompat(List<JSONObject> active) {
        Notification notif = buildFgsNotification(active.get(0));
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(FG_NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(FG_NOTIF_ID, notif);
            }
            return;
        } catch (Exception ignored) {
            try {
                startForeground(FG_NOTIF_ID, notif);
                return;
            } catch (Exception ignored2) {}
        }
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(FG_NOTIF_ID, notif);
        } catch (Exception ignored) {}
    }

    private void runOnMain(Runnable r) {
        if (Looper.myLooper() == Looper.getMainLooper()) r.run();
        else handler.post(r);
    }

    /** 前台服务常驻通知：LOW 渠道、CATEGORY_SERVICE、不弹横幅，只安静留通知栏并提供处理按钮 */
    Notification buildFgsNotification(JSONObject first) {
        String ikey = AlarmStore.str(first, "ikey", "");
        PendingIntent openPi = AlarmActivity.buildOpenPendingIntent(this);
        return new NotificationCompat.Builder(this, AlarmScheduler.FGS_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_notification)
            .setContentTitle(AlarmStore.str(first, "title", "工作台提醒"))
            .setContentText("持续响铃中 · " + AlarmStore.str(first, "timeText", ""))
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPi)
            .addAction(0, "10 分钟后再响", opPendingIntent("snooze", ikey))
            .addAction(0, "知道了", opPendingIntent("dismiss", ikey))
            .build();
    }

    /** 一次性全屏拉起通知：HIGH 渠道、带 fullScreenIntent 与双按钮，窗口显示后由 onAlarmWindowShown 撤销 */
    Notification buildFsiNotification(JSONObject first) {
        String ikey = AlarmStore.str(first, "ikey", "");
        PendingIntent openPi = AlarmActivity.buildOpenPendingIntent(this);
        return new NotificationCompat.Builder(this, AlarmScheduler.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_notification)
            .setContentTitle(AlarmStore.str(first, "title", "工作台提醒"))
            .setContentText(AlarmStore.str(first, "sub", "到点提醒") + " · " + AlarmStore.str(first, "timeText", "") + " · 持续响铃中")
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(false)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPi)
            .setFullScreenIntent(openPi, true)
            .addAction(0, "10 分钟后再响", opPendingIntent("snooze", ikey))
            .addAction(0, "知道了", opPendingIntent("dismiss", ikey))
            .build();
    }

    private static int piFlags(int base) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) return base | PendingIntent.FLAG_IMMUTABLE;
        return base;
    }

    private PendingIntent opPendingIntent(String op, String ikey) {
        Intent it = new Intent(this, AlarmReceiver.class);
        it.setAction(AlarmReceiver.ACTION_OP);
        it.setData(Uri.parse("wbworkbench://op/" + op + "/" + Uri.encode(ikey)));
        it.putExtra("op", op);
        it.putExtra("ikey", ikey);
        return PendingIntent.getBroadcast(this, op.hashCode() & 0xffff, it, piFlags(PendingIntent.FLAG_UPDATE_CURRENT));
    }

    private AudioAttributes alarmAudioAttrs() {
        return new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build();
    }

    private void startSoundIfNeeded() {
        try {
            if (player != null && player.isPlaying()) return;
            releasePlayer();
            final MediaPlayer mp = playerSupplierForTest != null ? playerSupplierForTest.get() : new MediaPlayer();
            mp.setAudioAttributes(alarmAudioAttrs());
            Uri uri = Uri.parse(ContentResolver.SCHEME_ANDROID_RESOURCE + "://" + getPackageName() + "/" + R.raw.wb_ringtone);
            mp.setDataSource(this, uri);
            mp.setLooping(true);
            mp.setVolume(1.0f, 1.0f);
            mp.setWakeMode(this, PowerManager.PARTIAL_WAKE_LOCK);
            attachLoopSafety(mp);
            mp.prepare();
            mp.start();
            player = mp;
        } catch (Exception e) {
            releasePlayer();
            try {
                MediaPlayer fallback = MediaPlayer.create(this, R.raw.wb_ringtone);
                if (fallback != null) {
                    fallback.setAudioAttributes(alarmAudioAttrs());
                    fallback.setLooping(true);
                    attachLoopSafety(fallback);
                    fallback.start();
                    player = fallback;
                }
            } catch (Exception ignored) {}
        }
    }

    private void attachLoopSafety(MediaPlayer mp) {
        lastRestartAtMs = -1L;
        mp.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
            @Override public void onCompletion(MediaPlayer m) {
                if (AlarmStore.getActiveRings(AlarmRingService.this).isEmpty()) return;
                long now = android.os.SystemClock.elapsedRealtime();
                long delay = 0;
                if (lastRestartAtMs >= 0 && now - lastRestartAtMs < 1000L) delay = 1000L - (now - lastRestartAtMs);
                lastRestartAtMs = now + delay;
                handler.postDelayed(() -> {
                    if (player != m || AlarmStore.getActiveRings(AlarmRingService.this).isEmpty()) return;
                    try { m.seekTo(0); m.start(); } catch (Exception ignored) {}
                }, delay);
            }
        });
    }

    private void releasePlayer() {
        if (player == null) return;
        try { if (player.isPlaying()) player.stop(); } catch (Exception ignored) {}
        try { player.release(); } catch (Exception ignored) {}
        player = null;
    }

    static Vibrator getRingVibrator(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager vm = (VibratorManager) ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            return vm != null ? vm.getDefaultVibrator() : null;
        }
        return (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
    }

    private void startVibrateIfNeeded() {
        try {
            vibrator = getRingVibrator(this);
            if (vibrator == null || !vibrator.hasVibrator()) return;
            long[] pattern = { 0, 450, 250 };
            vibrator.cancel();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
            } else {
                vibrator.vibrate(pattern, 0);
            }
        } catch (Exception ignored) {}
    }

    /** 线程安全入口：非主线程调用一律 post 到主线程执行 MediaPlayer 停止/释放 */
    void stopRingSelf() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            handler.post(this::stopRingSelfInternal);
            return;
        }
        stopRingSelfInternal();
    }

    private void stopRingSelfInternal() {
        running = false;
        if (activeInstance == this) activeInstance = null;
        handler.removeCallbacksAndMessages(null);
        releasePlayer();
        try { if (vibrator != null) vibrator.cancel(); } catch (Exception ignored) {}
        vibrator = null;
        if (wakeLock != null && wakeLock.isHeld()) {
            try { wakeLock.release(); } catch (Exception ignored) {}
        }
        wakeLock = null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) stopForeground(STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
        } catch (Exception ignored) {}
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(FG_NOTIF_ID);
                nm.cancel(FSI_NOTIF_ID);
            }
        } catch (Exception ignored) {}
        try { stopSelf(); } catch (Exception ignored) {}
        WBAlarmPlugin.emitRingState(this);
    }

    @Override public void onDestroy() {
        stopRingSelf();
        super.onDestroy();
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        running = activeInstance != null && activeInstance.player != null && activeInstance.player.isPlaying();
        super.onTaskRemoved(rootIntent);
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    MediaPlayer debugPlayer() { return player; }

    static boolean activePlayerNotRunning() {
        AlarmRingService inst = activeInstance;
        if (inst == null) return true;
        MediaPlayer mp = inst.player;
        return mp == null || !mp.isPlaying();
    }

    public static void ensureRinging(Context ctx) {
        if (AlarmStore.getActiveRings(ctx).isEmpty()) return;
        Intent si = new Intent(ctx, AlarmRingService.class).setAction(ACTION_ENSURE);
        startServiceSafe(ctx, si);
    }

    public static boolean startWithRing(Context ctx, JSONObject ring) {
        Intent si = new Intent(ctx, AlarmRingService.class)
            .setAction(ACTION_START)
            .putExtra(EXTRA_RING_JSON, ring.toString());
        boolean ok = startServiceSafe(ctx, si);
        if (!ok) {
            AlarmStore.addActiveRing(ctx, ring);
            AlarmActivity.launch(ctx);
        }
        return ok;
    }

    private static boolean startServiceSafe(Context ctx, Intent si) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(si);
            else ctx.startService(si);
            return true;
        } catch (Exception e) {
            try { ctx.startService(si); return true; } catch (Exception ignored) {}
        }
        return false;
    }

    public static void stopRinging(Context ctx) {
        AlarmRingService inst = activeInstance;
        if (inst != null) inst.stopRingSelf();
        try { ctx.stopService(new Intent(ctx, AlarmRingService.class)); } catch (Exception ignored) {}
    }
}
