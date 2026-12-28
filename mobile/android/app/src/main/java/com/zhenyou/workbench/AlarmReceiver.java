package com.zhenyou.workbench;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import org.json.JSONObject;

/**
 * 闹钟触发广播接收器：App 进程不在时由系统 AlarmManager 冷启动本进程执行，无需 WebView、无需联网。
 * 职责：去重（24h fired）+ 15 分钟补响窗口过滤 + 同步写正在响铃队列 + 拉起持续响铃前台服务 + 摘除单次排程。
 */
public class AlarmReceiver extends BroadcastReceiver {
    public static final String ACTION_OP = "com.zhenyou.workbench.action.RING_OP";

    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        String action = intent.getAction();

        if (ACTION_OP.equals(action)) {
            String op = intent.getStringExtra("op");
            String ikey = intent.getStringExtra("ikey");
            RingActions.execute(context, op == null ? RingActions.ACTION_DISMISS : op, ikey, false);
            return;
        }

        if (!AlarmScheduler.ACTION_FIRE.equals(action)) return;

        JSONObject alarm = null;
        String raw = intent.getStringExtra("payload");
        if (raw != null) {
            try { alarm = new JSONObject(raw); } catch (Exception ignored) {}
        }
        if (alarm == null) {
            alarm = new JSONObject();
            try {
                String ikey = intent.getStringExtra("ikey");
                alarm.put("ikey", ikey == null ? "" : ikey);
                alarm.put("title", intent.getStringExtra("title") == null ? "工作台提醒" : intent.getStringExtra("title"));
                alarm.put("kind", intent.getStringExtra("kind") == null ? "item" : intent.getStringExtra("kind"));
                alarm.put("recId", intent.getStringExtra("recId") == null ? "" : intent.getStringExtra("recId"));
                alarm.put("triggerAt", intent.getLongExtra("triggerAt", System.currentTimeMillis()));
            } catch (Exception ignored) {}
        }

        String ikey = AlarmStore.str(alarm, "ikey", "");
        long triggerAt = alarm.optLong("triggerAt", System.currentTimeMillis());
        long now = System.currentTimeMillis();

        // 触发即从待触发排程移除，配合 fired 去重双保险防重启重排
        AlarmStore.removeFiredInstance(context, ikey);

        if (AlarmStore.isFired(context, ikey)) return;
        if (now - triggerAt > AlarmScheduler.CATCH_UP_WINDOW_MS) {
            AlarmStore.markFired(context, ikey);
            return;
        }

        // 先同步写入正在响铃队列再启动服务：无论谁查询状态都不会读到“服务未起所以空队列”的中间态
        AlarmStore.markFired(context, ikey);
        AlarmStore.addActiveRing(context, alarm);
        // 不在这里用 WakeLock 提前点亮屏幕：提前点亮会让 SystemUI 评估 FSI 时屏幕已处于交互亮屏态从而降级成普通横幅；
        // 交给 fullScreenIntent 与 AlarmActivity 的 turnScreenOn 点亮屏幕并覆盖锁屏
        AlarmRingService.startWithRing(context, alarm);
    }
}
