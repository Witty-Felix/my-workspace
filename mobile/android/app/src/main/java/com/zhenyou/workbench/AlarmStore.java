package com.zhenyou.workbench;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 闹钟引擎持久层（SharedPreferences + JSON）。
 * 全部方法 synchronized：Capacitor 插件跑在独立线程，而 Service/Receiver/Activity 跑在主线程，读-改-写必须原子。
 * 写入统一同步 commit()：设完闹钟立刻杀进程/关机时磁盘与 AlarmManager 已同时落地。
 */
public final class AlarmStore {
    private static final String PREFS_NAME = "wb_alarm_engine";
    private static final String KEY_SCHEDULED = "scheduled_v1";          // 当前期望的未来业务闹钟（用于展示、重启重排）
    private static final String KEY_REGISTERED = "registered_v1";        // 已确认成功写入系统 AlarmManager 的业务闹钟（增量跳过与失败重试的基准）
    private static final String KEY_ONE_SHOTS = "one_shot_extra_v1";     // 推迟、试听、重启补响（业务 diff 绝不触碰）
    private static final String KEY_ACTIVE = "active_rings_v1";          // 正在响铃队列
    private static final String KEY_FIRED = "fired_keys_v1";             // 已触发实例键 -> 触发毫秒（24h 过期）
    private static final String KEY_PENDING_DONE = "pending_done_v1";    // 离线未送达的「顺手划掉完成」补发队列

    private static final long FIRED_TTL_MS = 24 * 60 * 60 * 1000L;

    private AlarmStore() {}

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static JSONArray readArray(Context ctx, String key) {
        String raw = prefs(ctx).getString(key, "[]");
        try {
            return new JSONArray(raw == null ? "[]" : raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private static void writeArray(Context ctx, String key, JSONArray arr) {
        prefs(ctx).edit().putString(key, arr.toString()).commit();
    }

    private static List<JSONObject> toList(JSONArray arr) {
        List<JSONObject> out = new ArrayList<>();
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o != null) out.add(o);
        }
        return out;
    }

    private static JSONArray toJsonArray(List<JSONObject> list) {
        JSONArray arr = new JSONArray();
        for (JSONObject o : list) arr.put(o);
        return arr;
    }

    private static void putSafe(JSONObject o, String k, Object v) {
        try { o.put(k, v); } catch (Exception ignored) {}
    }

    public static String str(JSONObject o, String key, String def) {
        if (o == null) return def;
        String v = o.optString(key, def);
        return (v == null || v.equals("null") || v.isEmpty()) ? def : v;
    }

    public static synchronized List<JSONObject> getScheduled(Context ctx) {
        return toList(readArray(ctx, KEY_SCHEDULED));
    }

    public static synchronized void saveScheduled(Context ctx, List<JSONObject> list) {
        writeArray(ctx, KEY_SCHEDULED, toJsonArray(list));
    }

    public static synchronized List<JSONObject> getRegistered(Context ctx) {
        return toList(readArray(ctx, KEY_REGISTERED));
    }

    public static synchronized void saveRegistered(Context ctx, List<JSONObject> list) {
        writeArray(ctx, KEY_REGISTERED, toJsonArray(list));
    }

    public static synchronized List<JSONObject> getExtraOneShots(Context ctx) {
        return toList(readArray(ctx, KEY_ONE_SHOTS));
    }

    public static synchronized void saveExtraOneShots(Context ctx, List<JSONObject> list) {
        writeArray(ctx, KEY_ONE_SHOTS, toJsonArray(list));
    }

    public static synchronized void upsertExtraOneShot(Context ctx, JSONObject obj) {
        String ikey = str(obj, "ikey", "");
        if (ikey.isEmpty()) return;
        List<JSONObject> list = getExtraOneShots(ctx);
        boolean replaced = false;
        for (int i = 0; i < list.size(); i++) {
            if (ikey.equals(str(list.get(i), "ikey", ""))) {
                list.set(i, obj);
                replaced = true;
                break;
            }
        }
        if (!replaced) list.add(obj);
        saveExtraOneShots(ctx, list);
    }

    /**
     * 已触发的一次性实例（业务触发点 / 推迟 / 试听 / 补响）从待触发列表摘除。
     * 配合 fired_keys 24h 去重双保险，防止重启重排或迟到的 PendingIntent 把响过的闹钟再播一遍。
     */
    public static synchronized void removeFiredInstance(Context ctx, String ikey) {
        if (ikey == null || ikey.isEmpty()) return;
        List<JSONObject> sched = new ArrayList<>();
        for (JSONObject o : getScheduled(ctx)) {
            if (!ikey.equals(str(o, "ikey", ""))) sched.add(o);
        }
        saveScheduled(ctx, sched);

        List<JSONObject> extra = new ArrayList<>();
        for (JSONObject o : getExtraOneShots(ctx)) {
            if (!ikey.equals(str(o, "ikey", ""))) extra.add(o);
        }
        saveExtraOneShots(ctx, extra);
    }

    public static synchronized List<JSONObject> getActiveRings(Context ctx) {
        return toList(readArray(ctx, KEY_ACTIVE));
    }

    public static synchronized void saveActiveRings(Context ctx, List<JSONObject> list) {
        writeArray(ctx, KEY_ACTIVE, toJsonArray(list));
    }

    public static synchronized void addActiveRing(Context ctx, JSONObject ring) {
        String ikey = str(ring, "ikey", "");
        if (ikey.isEmpty()) return;
        List<JSONObject> list = getActiveRings(ctx);
        boolean exists = false;
        for (int i = 0; i < list.size(); i++) {
            if (ikey.equals(str(list.get(i), "ikey", ""))) {
                list.set(i, ring);
                exists = true;
                break;
            }
        }
        if (!exists) list.add(ring);
        saveActiveRings(ctx, list);
    }

    public static synchronized boolean removeActiveRing(Context ctx, String ikey) {
        if (ikey == null || ikey.isEmpty()) return false;
        List<JSONObject> list = getActiveRings(ctx);
        List<JSONObject> next = new ArrayList<>();
        boolean removed = false;
        for (JSONObject o : list) {
            if (ikey.equals(str(o, "ikey", ""))) removed = true;
            else next.add(o);
        }
        if (removed) saveActiveRings(ctx, next);
        return removed;
    }

    public static synchronized void clearActiveRings(Context ctx) {
        writeArray(ctx, KEY_ACTIVE, new JSONArray());
    }

    private static JSONObject readFiredMap(Context ctx, long nowMs) {
        JSONObject raw;
        try {
            raw = new JSONObject(prefs(ctx).getString(KEY_FIRED, "{}"));
        } catch (Exception e) {
            raw = new JSONObject();
        }
        JSONObject clean = new JSONObject();
        Iterator<String> it = raw.keys();
        while (it.hasNext()) {
            String k = it.next();
            long ts = raw.optLong(k, 0);
            if (ts > 0 && nowMs - ts < FIRED_TTL_MS) putSafe(clean, k, ts);
        }
        return clean;
    }

    public static synchronized void markFired(Context ctx, String ikey) {
        if (ikey == null || ikey.isEmpty()) return;
        JSONObject clean = readFiredMap(ctx, System.currentTimeMillis());
        putSafe(clean, ikey, System.currentTimeMillis());
        prefs(ctx).edit().putString(KEY_FIRED, clean.toString()).commit();
    }

    public static synchronized boolean isFired(Context ctx, String ikey) {
        if (ikey == null || ikey.isEmpty()) return false;
        JSONObject clean = readFiredMap(ctx, System.currentTimeMillis());
        return clean.has(ikey);
    }

    public static synchronized List<String> getFiredKeys(Context ctx) {
        JSONObject clean = readFiredMap(ctx, System.currentTimeMillis());
        prefs(ctx).edit().putString(KEY_FIRED, clean.toString()).commit();
        List<String> out = new ArrayList<>();
        Iterator<String> it = clean.keys();
        while (it.hasNext()) out.add(it.next());
        return out;
    }

    public static synchronized void addPendingDone(Context ctx, String kind, String recId) {
        if (recId == null || recId.isEmpty()) return;
        List<JSONObject> list = getPendingDone(ctx);
        for (JSONObject o : list) {
            if (kind.equals(str(o, "kind", "")) && recId.equals(str(o, "recId", ""))) return;
        }
        JSONObject item = new JSONObject();
        putSafe(item, "kind", kind);
        putSafe(item, "recId", recId);
        list.add(item);
        writeArray(ctx, KEY_PENDING_DONE, toJsonArray(list));
    }

    public static synchronized List<JSONObject> getPendingDone(Context ctx) {
        return toList(readArray(ctx, KEY_PENDING_DONE));
    }

    public static synchronized void removePendingDone(Context ctx, String kind, String recId) {
        List<JSONObject> next = new ArrayList<>();
        for (JSONObject o : getPendingDone(ctx)) {
            if (!(kind.equals(str(o, "kind", "")) && recId.equals(str(o, "recId", "")))) next.add(o);
        }
        writeArray(ctx, KEY_PENDING_DONE, toJsonArray(next));
    }
}
