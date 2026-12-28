package com.zhenyou.workbench;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONObject;

/**
 * 原生闹钟排程器：AlarmManager.setAlarmClock（真闹钟级别，Doze 深睡无配额延迟，国产 ROM 优先放行）。
 * 排程失败不吞：整条降级链都写不进系统 AlarmManager 时抛异常，上层 reject 给可见重试提示，绝不谎报「已排」。
 */
public final class AlarmScheduler {
    public static final String ACTION_FIRE = "com.zhenyou.workbench.action.FIRE_ALARM";
    public static final String CHANNEL_ID = "wb-alarm-v3"; // 高优提醒渠道：发一次性 FSI 全屏拉起用（声音=null 防双声源，短震动使 isNoisy=true 允许 FSI）
    public static final String FGS_CHANNEL_ID = "wb-alarm-fgs-low"; // 前台服务常驻低优渠道：只安静待通知栏，不弹悬浮横幅遮挡闹钟窗
    private static final String LEGACY_CHANNEL_V2 = "wb-alarm-v2";
    private static final String LEGACY_CHANNEL_V1 = "wb-alarm";
    private static final String URI_SCHEME = "wbworkbench";
    public static final long CATCH_UP_WINDOW_MS = 15 * 60 * 1000L; // 与 ADR-0011 一致：15 分钟补响窗口

    private AlarmScheduler() {}

    public static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        try {
            nm.deleteNotificationChannel(LEGACY_CHANNEL_V1);
            nm.deleteNotificationChannel(LEGACY_CHANNEL_V2);
        } catch (Exception ignored) {}
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "工作台闹钟响铃", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("到点持续循环响铃并弹出到点提醒窗口");
        ch.setSound(null, null); // 长铃声 100% 归 MediaPlayer 循环播放，渠道不发声防双声源
        // 渠道保留一次 120ms 短震动：让通知 isNoisy=true（非静默通知才会被 Android 14/15 允许触发 FSI 与强提醒）；持续震动由服务 Vibrator 驱动
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[]{ 0, 120 });
        ch.setShowBadge(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);

        NotificationChannel fgs = new NotificationChannel(FGS_CHANNEL_ID, "工作台闹钟后台服务", NotificationManager.IMPORTANCE_LOW);
        fgs.setDescription("响铃期间保持持续发声的前台服务常驻通知（不弹横幅）");
        fgs.setSound(null, null);
        fgs.enableVibration(false);
        fgs.setShowBadge(false);
        fgs.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(fgs);
    }

    public static boolean canScheduleExact(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        return am != null && am.canScheduleExactAlarms();
    }

    /**
     * 业务闹钟整体增量同步：未变化项不动，移除/改期项精确取消。
     * 返回写入系统 AlarmManager 成功的条数；有任一条降级链全失败则先保住本地持久化再抛异常，由插件层 reject。
     */
    public static int syncBusinessAlarms(Context ctx, List<JSONObject> desiredRaw) {
        ensureChannel(ctx);
        List<JSONObject> desired = new ArrayList<>();
        Map<String, JSONObject> desiredMap = new HashMap<>();
        for (JSONObject o : desiredRaw) {
            if (o == null) continue;
            String ikey = AlarmStore.str(o, "ikey", "");
            long at = o.optLong("triggerAt", 0);
            if (ikey.isEmpty() || at <= 0 || desiredMap.containsKey(ikey)) continue;
            desired.add(o);
            desiredMap.put(ikey, o);
        }

        // diff 跳过只看「已确认成功写入 AlarmManager 的 registered」而非期望列表 scheduled：
        // 上次写失败的项不在 registered 里，下次同步/点刷新必定重试，不会出现「报已排但没排进系统」
        List<JSONObject> prevReg = AlarmStore.getRegistered(ctx);
        Map<String, JSONObject> prevRegMap = new HashMap<>();
        for (JSONObject o : prevReg) prevRegMap.put(AlarmStore.str(o, "ikey", ""), o);

        for (Map.Entry<String, JSONObject> e : prevRegMap.entrySet()) {
            String ikey = e.getKey();
            JSONObject target = desiredMap.get(ikey);
            if (target == null || e.getValue().optLong("triggerAt", 0) != target.optLong("triggerAt", 0)) {
                cancelAlarm(ctx, ikey);
            }
        }

        // 期望列表同步落盘：重启重排仍有完整数据；已注册列表只收确认写成功的项
        AlarmStore.saveScheduled(ctx, desired);

        int failed = 0;
        List<JSONObject> nextReg = new ArrayList<>();
        for (JSONObject o : desired) {
            String ikey = AlarmStore.str(o, "ikey", "");
            JSONObject old = prevRegMap.get(ikey);
            if (old != null && old.optLong("triggerAt", 0) == o.optLong("triggerAt", 0)) {
                nextReg.add(o);
                continue;
            }
            if (scheduleAlarm(ctx, o)) nextReg.add(o);
            else failed++;
        }
        AlarmStore.saveRegistered(ctx, nextReg);
        if (failed > 0) throw new IllegalStateException("部分闹钟未写入系统 AlarmManager");
        return desired.size();
    }

    /** 排一次性额外提醒（10 分钟推迟 / 试听 / 重启补响）：存独立列表，业务同步不会误删。返回是否成功排进系统 */
    public static boolean scheduleExtraOneShot(Context ctx, JSONObject obj) {
        ensureChannel(ctx);
        AlarmStore.upsertExtraOneShot(ctx, obj);
        return scheduleAlarm(ctx, obj);
    }

    public static void cancelAlarm(Context ctx, String ikey) {
        if (ikey == null || ikey.isEmpty()) return;
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        Intent intent = buildFireIntent(ctx, ikey, null);
        int flags = PendingIntent.FLAG_NO_CREATE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getBroadcast(ctx, requestCodeFor(ikey), intent, flags);
        if (pi != null) {
            if (am != null) am.cancel(pi);
            pi.cancel();
        }
    }

    private static Intent buildFireIntent(Context ctx, String ikey, JSONObject payload) {
        Intent intent = new Intent(ctx, AlarmReceiver.class);
        intent.setAction(ACTION_FIRE);
        // data URI 带唯一 ikey：PendingIntent.filterEquals 区分不同实例，取消与查找互不串号
        intent.setData(Uri.parse(URI_SCHEME + "://fire/" + Uri.encode(ikey)));
        if (payload != null) intent.putExtra("payload", payload.toString());
        return intent;
    }

    public static int requestCodeFor(String ikey) {
        return ikey.hashCode() & 0x7fffffff;
    }

    private static boolean scheduleAlarm(Context ctx, JSONObject alarm) {
        String ikey = AlarmStore.str(alarm, "ikey", "");
        long triggerAt = alarm.optLong("triggerAt", 0);
        if (ikey.isEmpty() || triggerAt <= 0) return false;
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return false;

        Intent fireIntent = buildFireIntent(ctx, ikey, alarm);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent opPi = PendingIntent.getBroadcast(ctx, requestCodeFor(ikey), fireIntent, flags);

        Intent showIntent = new Intent(ctx, MainActivity.class);
        showIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent showPi = PendingIntent.getActivity(ctx, requestCodeFor(ikey), showIntent, flags);

        if (canScheduleExact(ctx)) {
            try {
                // setAlarmClock 享受 Doze 豁免与国产 ROM 闹钟优先级（与系统时钟 App 同级）
                am.setAlarmClock(new AlarmManager.AlarmClockInfo(triggerAt, showPi), opPi);
                return true;
            } catch (RuntimeException ignored) {}
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, opPi);
            } else {
                am.setExact(AlarmManager.RTC_WAKEUP, triggerAt, opPi);
            }
            return true;
        } catch (RuntimeException ignored) {}
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, opPi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, triggerAt, opPi);
            }
            return true;
        } catch (RuntimeException ignored) {}
        return false;
    }

    /**
     * 开机 / 覆盖安装 / 改时间或时区后，仅凭本地持久化重排（不依赖 WebView 与网络）：
     * - 未来业务项留在 scheduled 按原时刻重排（与下次 JS 业务同步 diff 完全对齐）；
     * - 15 分钟窗口内错过的业务项转存独立 one_shot_extra（catchUp=true，保留原 ikey，触发时刻排到 1.5s 后），
     *   下次业务 diff 绝不会把它撤掉；
     * - 超 15 分钟旧点丢弃。
     */
    public static void rearmAfterTimeChange(Context ctx, long nowMs) {
        ensureChannel(ctx);
        List<JSONObject> futureSched = new ArrayList<>();
        List<JSONObject> mergedExtra = new ArrayList<>();

        for (JSONObject o : AlarmStore.getScheduled(ctx)) {
            long at = o.optLong("triggerAt", 0);
            if (at <= 0 || nowMs - at > CATCH_UP_WINDOW_MS) continue;
            if (at > nowMs) futureSched.add(o);
            else mergedExtra.add(buildCatchUpCopy(o, nowMs));
        }
        for (JSONObject o : AlarmStore.getExtraOneShots(ctx)) {
            long at = o.optLong("triggerAt", 0);
            if (at <= 0 || nowMs - at > CATCH_UP_WINDOW_MS) continue;
            mergedExtra.add(o);
        }

        AlarmStore.saveScheduled(ctx, futureSched);
        AlarmStore.saveExtraOneShots(ctx, mergedExtra);
        List<JSONObject> rearmedReg = new ArrayList<>();
        for (JSONObject o : futureSched) {
            // 重启重排没写进系统的项不记入 registered，下次同步会重试
            if (scheduleAlarm(ctx, o)) rearmedReg.add(o);
        }
        AlarmStore.saveRegistered(ctx, rearmedReg);
        for (JSONObject o : mergedExtra) scheduleAlarm(ctx, o);
        DoneSyncer.flushPendingDoneAsync(ctx);
    }

    private static JSONObject buildCatchUpCopy(JSONObject src, long nowMs) {
        JSONObject copy = new JSONObject();
        try {
            copy = new JSONObject(src.toString());
            copy.put("triggerAt", nowMs + 1500L);
            copy.put("catchUp", true);
        } catch (Exception ignored) {}
        return copy;
    }

    public static long nextTriggerAt(Context ctx) {
        long min = Long.MAX_VALUE;
        List<JSONObject> all = new ArrayList<>(AlarmStore.getScheduled(ctx));
        all.addAll(AlarmStore.getExtraOneShots(ctx));
        for (JSONObject o : all) {
            long at = o.optLong("triggerAt", 0);
            if (at > System.currentTimeMillis() && at < min) min = at;
        }
        return min == Long.MAX_VALUE ? 0L : min;
    }
}
