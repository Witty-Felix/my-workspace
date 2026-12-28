package com.zhenyou.workbench;

import android.content.Context;
import java.util.List;
import org.json.JSONObject;

/**
 * 到点提醒三个动作的唯一执行处：网页响铃卡、原生全屏到点窗、通知栏按钮全部汇聚到这里，
 * 保证「知道了 / 10 分钟后再响 / ✓ 顺手划掉完成」在任何入口效果一致、状态同步、铃声一致停止。
 */
public final class RingActions {
    public static final String ACTION_SNOOZE = "snooze";
    public static final String ACTION_DISMISS = "dismiss";
    public static final String ACTION_DISMISS_ALL = "dismissAll";
    public static final String ACTION_DONE = "done";

    private RingActions() {}

    public static JSONObject findActiveByIkey(Context ctx, String ikey) {
        if (ikey == null) return null;
        for (JSONObject o : AlarmStore.getActiveRings(ctx)) {
            if (ikey.equals(AlarmStore.str(o, "ikey", ""))) return o;
        }
        return null;
    }

    public static void execute(Context ctx, String action, String ikey, boolean fromWeb) {
        Context app = ctx.getApplicationContext();
        String act = action == null ? ACTION_DISMISS : action;

        if (ACTION_DISMISS_ALL.equals(act)) {
            for (JSONObject o : AlarmStore.getActiveRings(app)) {
                AlarmStore.markFired(app, AlarmStore.str(o, "ikey", ""));
            }
            AlarmStore.clearActiveRings(app);
        } else if (ACTION_SNOOZE.equals(act)) {
            JSONObject target = findActiveByIkey(app, ikey);
            // 通知栏按钮可能来自已过期刷新前的条目：找不到也兜底停掉整条，避免死响
            AlarmStore.removeActiveRing(app, ikey);
            if (ikey != null) AlarmStore.markFired(app, ikey);
            if (target != null) {
                long snoozeAt = System.currentTimeMillis() + 10 * 60 * 1000L;
                try {
                    JSONObject copy = new JSONObject(target.toString());
                    copy.put("ikey", bidOf(ikey) + "@" + snoozeAt);
                    copy.put("triggerAt", snoozeAt);
                    copy.put("snooze", true);
                    AlarmScheduler.scheduleExtraOneShot(app, copy);
                } catch (Exception ignored) {}
            }
        } else if (ACTION_DONE.equals(act)) {
            JSONObject target = findActiveByIkey(app, ikey);
            AlarmStore.removeActiveRing(app, ikey);
            if (ikey != null) AlarmStore.markFired(app, ikey);
            if (target != null && !fromWeb) {
                DoneSyncer.markDoneAsync(app, AlarmStore.str(target, "kind", "item"), AlarmStore.str(target, "recId", ""));
            }
        } else {
            AlarmStore.removeActiveRing(app, ikey);
            if (ikey != null) AlarmStore.markFired(app, ikey);
        }

        List<JSONObject> left = AlarmStore.getActiveRings(app);
        if (left.isEmpty()) {
            AlarmRingService.stopRinging(app);
        } else {
            AlarmRingService.ensureRinging(app);
        }
        WBAlarmPlugin.emitRingState(app);
    }

    /** ikey 形如 i:abc@1735000000000 -> i:abc（与 ADR-0011 bid 规则一致） */
    public static String bidOf(String ikey) {
        int idx = ikey.indexOf('@');
        return idx > 0 ? ikey.substring(0, idx) : ikey;
    }
}
