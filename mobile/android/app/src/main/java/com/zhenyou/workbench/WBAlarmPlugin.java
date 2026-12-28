package com.zhenyou.workbench;

import android.Manifest;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.appcompat.app.AlertDialog;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import org.json.JSONObject;

/**
 * 原生闹钟引擎 Capacitor 桥（name = WBAlarm），由 MainActivity 在 super.onCreate 前 registerPlugin 注册，
 * 真机通过 window.Capacitor.Plugins.WBAlarm 调用（ADR-0012 记录的真机注入结构）。
 */
@CapacitorPlugin(
    name = "WBAlarm",
    permissions = { @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" }) }
)
public class WBAlarmPlugin extends Plugin {
    private static WBAlarmPlugin activeInstance = null;

    @Override public void load() {
        super.load();
        activeInstance = this;
        AlarmScheduler.ensureChannel(getContext());
    }

    @Override protected void handleOnDestroy() {
        if (activeInstance == this) activeInstance = null;
        super.handleOnDestroy();
    }

    /* ---------------- 原生 -> Web 事件通知 ---------------- */

    public static void emitRingState(Context ctx) {
        WBAlarmPlugin p = activeInstance;
        if (p != null) {
            try { p.notifyListeners("nativeRingStateChanged", p.buildStateJson(), false); } catch (Exception ignored) {}
        }
    }

    public static void emitFeedRefresh(Context ctx) {
        WBAlarmPlugin p = activeInstance;
        if (p != null) {
            try { p.notifyListeners("nativeFeedChanged", new JSObject().put("at", System.currentTimeMillis()), false); } catch (Exception ignored) {}
        }
    }

    /* ---------------- 权限与状态 ---------------- */

    public static boolean canUseFullScreen(Context ctx) {
        if (Build.VERSION.SDK_INT < 34) return true;
        try {
            NotificationManager nm = ctx.getSystemService(NotificationManager.class);
            return nm != null && nm.canUseFullScreenIntent();
        } catch (Exception e) {
            return true;
        }
    }

    public static boolean isBatteryUnrestricted(Context ctx) {
        try {
            PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
            return pm != null && pm.isIgnoringBatteryOptimizations(ctx.getPackageName());
        } catch (Exception e) {
            return false;
        }
    }

    private JSObject buildPermissionsJson() {
        boolean notifGranted = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
        if (Build.VERSION.SDK_INT >= 33) {
            notifGranted = notifGranted && (getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED);
        }
        JSObject o = new JSObject();
        o.put("display", notifGranted ? "granted" : "prompt");
        o.put("exact_alarm", AlarmScheduler.canScheduleExact(getContext()) ? "granted" : "denied");
        o.put("full_screen", canUseFullScreen(getContext()) ? "granted" : "denied");
        o.put("battery_unrestricted", isBatteryUnrestricted(getContext()));
        return o;
    }

    @Override @PluginMethod
    public void checkPermissions(PluginCall call) {
        call.resolve(buildPermissionsJson());
    }

    @Override @PluginMethod
    public void requestPermissions(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || getPermissionState("notifications") == PermissionState.GRANTED
            || getActivity() == null) {
            call.resolve(buildPermissionsJson());
            return;
        }
        requestPermissionForAlias("notifications", call, "wbPermissionsCallback");
    }

    @PermissionCallback
    private void wbPermissionsCallback(PluginCall call) {
        call.resolve(buildPermissionsJson());
    }

    @PluginMethod
    public void getRingState(PluginCall call) {
        call.resolve(buildStateJson());
    }

    private JSObject buildStateJson() {
        List<JSONObject> rings = AlarmStore.getActiveRings(getContext());
        JSArray ringArr = new JSArray();
        for (JSONObject r : rings) ringArr.put(r);
        JSArray firedArr = new JSArray();
        for (String k : AlarmStore.getFiredKeys(getContext())) firedArr.put(k);

        JSObject o = new JSObject();
        o.put("ringing", !rings.isEmpty());
        o.put("rings", ringArr);
        o.put("firedKeys", firedArr);
        o.put("scheduledCount", AlarmStore.getScheduled(getContext()).size());
        o.put("extraCount", AlarmStore.getExtraOneShots(getContext()).size());
        o.put("nextTriggerAt", AlarmScheduler.nextTriggerAt(getContext()));
        o.put("permissions", buildPermissionsJson());
        return o;
    }

    /* ---------------- 排程 ---------------- */

    @PluginMethod
    public void setAlarms(PluginCall call) {
        JSArray arr = call.getArray("alarms");
        if (arr == null) {
            call.reject("缺少闹钟列表");
            return;
        }
        List<JSONObject> list = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o != null) list.add(o);
        }
        int count;
        try {
            count = AlarmScheduler.syncBusinessAlarms(getContext(), list);
        } catch (Exception e) {
            // 降级链全失败时明确 reject，前端显示可操作重试提示，绝不谎报「已排 N 条」
            call.reject("部分闹钟未写入系统，请检查精确闹钟权限后点刷新");
            return;
        }
        DoneSyncer.flushPendingDoneAsync(getContext());
        JSObject res = buildStateJson();
        res.put("count", count);
        call.resolve(res);
    }

    @PluginMethod
    public void scheduleTestRing(PluginCall call) {
        Integer delayArg = call.getInt("delaySeconds", 5);
        int delaySec = delayArg == null ? 5 : Math.max(1, Math.min(60, delayArg));
        long at = System.currentTimeMillis() + delaySec * 1000L;
        try {
            JSONObject o = new JSONObject();
            o.put("ikey", "test@" + at);
            o.put("kind", "test");
            o.put("recId", "");
            o.put("title", "测试闹钟 · 持续响铃");
            o.put("note", "确认铃声连续不停，后台与息屏都能弹出");
            o.put("timeText", new SimpleDateFormat("HH:mm", Locale.getDefault()).format(new Date(at)));
            o.put("dateStr", new SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(new Date(at)));
            o.put("sub", "闹钟试听");
            o.put("triggerAt", at);
            o.put("snooze", true);
            o.put("test", true);
            if (!AlarmScheduler.scheduleExtraOneShot(getContext(), o)) {
                call.reject("排试听闹钟失败，请检查精确闹钟权限");
                return;
            }
            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("triggerAt", at);
            res.put("delaySeconds", delaySec);
            call.resolve(res);
        } catch (Exception e) {
            call.reject("排试听闹钟失败，请检查精确闹钟权限");
        }
    }

    /** 网页定时器捕获到「刚过期 15 分钟内」补响项时交给原生服务发声（原生 isFired 去重防双响） */
    @PluginMethod
    public void startRings(PluginCall call) {
        JSArray arr = call.getArray("rings", new JSArray());
        int started = 0;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject r = arr.optJSONObject(i);
            if (r == null) continue;
            String ikey = AlarmStore.str(r, "ikey", "");
            if (ikey.isEmpty() || AlarmStore.isFired(getContext(), ikey)) continue;
            AlarmStore.markFired(getContext(), ikey);
            // 同步先写 active_rings 再异步启服务：buildStateJson() 当次即返回非空，网页不会闪清响铃卡
            AlarmStore.addActiveRing(getContext(), r);
            AlarmRingService.startWithRing(getContext(), r);
            started++;
        }
        JSObject res = buildStateJson();
        res.put("started", started);
        call.resolve(res);
    }

    @PluginMethod
    public void ringAction(PluginCall call) {
        String action = call.getString("action", RingActions.ACTION_DISMISS);
        String ikey = call.getString("ikey");
        Boolean fromWeb = call.getBoolean("fromWeb", Boolean.FALSE);
        RingActions.execute(getContext(), action, ikey, Boolean.TRUE.equals(fromWeb));
        call.resolve(buildStateJson());
    }

    /* ---------------- 系统设置跳转 ---------------- */

    @PluginMethod
    public void openSettings(PluginCall call) {
        String target = call.getString("target", "app");
        boolean ok = startSettingsWithFallback(getContext(), target);
        JSObject res = new JSObject();
        res.put("opened", ok);
        res.put("target", target);
        call.resolve(res);
    }

    /** 原生「后台保活设置」菜单：把荣耀 MagicOS 上决定后台/息屏/退出能否弹响的开关集中一处引导 */
    @PluginMethod
    public void showGuardDialog(final PluginCall call) {
        if (getActivity() == null) {
            call.reject("当前界面未就绪，请稍后重试");
            return;
        }
        getActivity().runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    final String[] labels = {
                        "自启动 / 应用启动管理（允许自启动）",
                        "电池优化（改为「不限制」）",
                        "通知权限（允许弹窗提醒）",
                        "闹钟和提醒（允许精确闹钟）",
                        "全屏提醒（锁屏/息屏弹出窗口）",
                        "悬浮窗 / 后台弹出界面（亮屏在别的应用里直接弹窗）"
                    };
                    final String[] targets = { "autostart", "battery", "notifications", "exact", "fullscreen", "overlay" };
                    new AlertDialog.Builder(getActivity())
                        .setTitle("后台闹钟保活设置")
                        .setMessage("退出 App、切到其他应用或息屏后仍要响铃弹窗，请确认下面几项已放行：")
                        .setItems(labels, (d, which) -> {
                            startSettingsWithFallback(getContext(), targets[which]);
                            d.dismiss();
                        })
                        .setNegativeButton("知道了", (d, w) -> d.dismiss())
                        .show();
                    call.resolve(new JSObject().put("shown", true));
                } catch (Exception e) {
                    call.reject("打不开保活设置菜单，请从系统设置进入应用详情");
                }
            }
        });
    }

    public static boolean startSettingsWithFallback(Context ctx, String target) {
        List<Intent> candidates = buildSettingsCandidates(ctx, target);
        for (Intent it : candidates) {
            try {
                it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(it);
                return true;
            } catch (Exception ignored) {}
        }
        return false;
    }

    public static List<Intent> buildSettingsCandidates(Context ctx, String target) {
        String pkg = ctx.getPackageName();
        Uri pkgUri = Uri.parse("package:" + pkg);
        List<Intent> out = new ArrayList<>();

        if ("autostart".equals(target)) {
            String[][] comps = {
                { "com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity" },
                { "com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity" },
                { "com.huawei.systemmanager", "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity" }
            };
            for (String[] c : comps) {
                Intent it = new Intent();
                it.setComponent(new ComponentName(c[0], c[1]));
                out.add(it);
            }
        } else if ("battery".equals(target)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                out.add(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            }
        } else if ("notifications".equals(target)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent it = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                it.putExtra(Settings.EXTRA_APP_PACKAGE, pkg);
                out.add(it);
            }
        } else if ("exact".equals(target)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                out.add(new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, pkgUri));
            }
        } else if ("fullscreen".equals(target)) {
            if (Build.VERSION.SDK_INT >= 34) {
                out.add(new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, pkgUri));
            }
        } else if ("overlay".equals(target)) {
            out.add(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, pkgUri));
        }

        // 兜底一定是应用详情页（永远可打开，除非系统异常）
        out.add(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri));
        return out;
    }
}
