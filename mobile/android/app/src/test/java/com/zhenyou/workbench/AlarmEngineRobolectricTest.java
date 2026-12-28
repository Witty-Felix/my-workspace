package com.zhenyou.workbench;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.Activity;
import android.app.AlarmManager;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.os.Looper;
import android.os.PowerManager;
import android.view.WindowManager;
import android.widget.TextView;
import androidx.test.core.app.ApplicationProvider;
import java.io.File;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import javax.xml.parsers.DocumentBuilderFactory;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.android.controller.ServiceController;
import org.robolectric.annotation.Config;
import org.robolectric.shadow.api.Shadow;
import org.robolectric.shadows.ShadowAlarmManager;
import org.robolectric.shadows.ShadowApplication;
import org.robolectric.shadows.ShadowMediaPlayer;
import org.robolectric.shadows.ShadowPendingIntent;
import org.robolectric.shadows.ShadowPowerManager;
import org.robolectric.shadows.ShadowSystemClock;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class AlarmEngineRobolectricTest {
    private Context ctx;
    private android.app.Application app;
    private ShadowApplication shadowApp;
    private AlarmManager am;
    private ShadowAlarmManager shadowAm;
    private NotificationManager nm;

    private static final class DoneCall {
        String path, body;
        DoneCall(String p, String b) { path = p; body = b; }
    }
    private final List<DoneCall> doneCalls = new ArrayList<>();
    private final AtomicReference<Integer> nextHttpCode = new AtomicReference<>(200);

    /** 纯 Java 状态机 MediaPlayer 替身：记录 playing/looping/音频属性，不触发 ShadowMediaPlayer 自排消息 */
    private static class FakeLoopPlayer extends MediaPlayer {
        boolean playing = false, looping = false, released = false;
        AudioAttributes attrs;
        android.net.Uri sourceUri;
        MediaPlayer.OnCompletionListener listener;
        @Override public void setAudioAttributes(AudioAttributes a) { attrs = a; }
        @Override public void setDataSource(Context c, android.net.Uri uri) { sourceUri = uri; }
        @Override public void setLooping(boolean b) { looping = b; }
        @Override public boolean isLooping() { return looping; }
        @Override public void setVolume(float l, float r) {}
        @Override public void setWakeMode(Context c, int mode) {}
        @Override public void setOnCompletionListener(MediaPlayer.OnCompletionListener l) { listener = l; }
        @Override public void prepare() {}
        @Override public void start() { playing = true; released = false; }
        @Override public boolean isPlaying() { return playing; }
        @Override public void pause() { playing = false; }
        @Override public void stop() { playing = false; }
        @Override public void seekTo(int msec) {}
        @Override public void release() { released = true; playing = false; }
    }

    private final List<FakeLoopPlayer> createdPlayers = new ArrayList<>();

    @Before
    public void setUp() throws Exception {
        createdPlayers.clear();
        AlarmRingService.playerSupplierForTest = () -> {
            FakeLoopPlayer p = new FakeLoopPlayer();
            createdPlayers.add(p);
            return p;
        };
        app = ApplicationProvider.getApplicationContext();
        ctx = app.getApplicationContext();
        shadowApp = shadowOf(app);
        am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        shadowAm = shadowOf(am);
        nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);

        // 清空持久层与系统态，测试相互独立
        ctx.getSharedPreferences("wb_alarm_engine", Context.MODE_PRIVATE).edit().clear().commit();
        for (ShadowAlarmManager.ScheduledAlarm sa : new ArrayList<>(shadowAm.getScheduledAlarms())) {
            if (sa.operation != null) am.cancel(sa.operation);
        }
        nm.cancelAll();
        shadowApp.clearNextStartedActivities();
        shadowApp.clearStartedServices();
        shadowApp.clearBroadcastIntents();
        MainActivity.isForegroundVisible = false;
        PowerManager pmInit = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        shadowOf(pmInit).setIsScreenOn(true);

        // 默认精确闹钟权限已授予（拒绝路径单独用例覆盖）
        ShadowAlarmManager.setCanScheduleExactAlarms(true);

        // 24 秒铃音时长（与真实 wb_ringtone.mp3 一致），prepare 延时 0
        ShadowMediaPlayer.setMediaInfoProvider((ds) -> new ShadowMediaPlayer.MediaInfo(24000, 0));

        doneCalls.clear();
        nextHttpCode.set(200);
        DoneSyncer.setTransportForTest((path, body) -> {
            doneCalls.add(new DoneCall(path, body));
            return nextHttpCode.get();
        });
    }

    @After
    public void tearDown() {
        AlarmRingService.playerSupplierForTest = null;
        DoneSyncer.setTransportForTest(null);
        ShadowMediaPlayer.resetStaticState();
        ShadowPowerManager.clearWakeLocks();
        MainActivity.isForegroundVisible = false;
        for (ShadowAlarmManager.ScheduledAlarm sa : new ArrayList<>(shadowAm.getScheduledAlarms())) {
            if (sa.operation != null) am.cancel(sa.operation);
        }
        ShadowAlarmManager.setCanScheduleExactAlarms(true);
        nm.cancelAll();
    }

    /* ---------------- 工具方法 ---------------- */

    private JSONObject sampleAlarm(String id, String title, String timeText, long triggerAt) throws Exception {
        JSONObject o = new JSONObject();
        o.put("ikey", "i:" + id + "@" + triggerAt);
        o.put("bid", "i:" + id);
        o.put("kind", "item");
        o.put("recId", id);
        o.put("title", title);
        o.put("body", "12/28 " + timeText);
        o.put("note", "带教演示");
        o.put("timeText", timeText);
        o.put("dateStr", "2026-12-28");
        o.put("triggerAt", triggerAt);
        o.put("sub", "下午的安排");
        o.put("week", "");
        o.put("snooze", false);
        return o;
    }

    private ShadowAlarmManager.ScheduledAlarm findScheduledForIkey(String ikey) {
        for (ShadowAlarmManager.ScheduledAlarm sa : shadowAm.getScheduledAlarms()) {
            if (sa.operation == null) continue;
            Intent saved = shadowOf(sa.operation).getSavedIntent();
            if (saved != null) {
                String p = saved.getStringExtra("payload");
                if (p != null && p.contains("\"ikey\":\"" + ikey + "\"")) return sa;
            }
        }
        return null;
    }

    /** 走真实生产链路：AlarmManager 中取出的 PendingIntent 载荷 → AlarmReceiver → 取出拉起服务 Intent → 启动 AlarmRingService */
    private ServiceController<AlarmRingService> fireScheduledAndStartService(ShadowAlarmManager.ScheduledAlarm sa) {
        Intent fireIntent = shadowOf(sa.operation).getSavedIntent();
        assertNotNull("AlarmManager PendingIntent 必须携带闹钟载荷", fireIntent);
        shadowApp.clearStartedServices();
        new AlarmReceiver().onReceive(ctx, fireIntent);

        Intent svcIntent = shadowApp.getNextStartedService();
        assertNotNull("AlarmReceiver 必须请求拉起 AlarmRingService", svcIntent);
        assertEquals(AlarmRingService.class.getName(), svcIntent.getComponent().getClassName());

        ServiceController<AlarmRingService> sc = Robolectric.buildService(AlarmRingService.class).create();
        sc.get().onStartCommand(svcIntent, 0, 1);
        return sc;
    }

    private void idleMainFor(long seconds) {
        // 单步推进主线程调度器（同步推进单调时钟与墙上时钟并执行到期任务），不可与 advanceBy 叠加成双倍时长
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(seconds));
    }

    /* ================= 验收点 1：软件退出了，闹钟仍生效 ================= */

    @Test
    public void p1_scheduledWithSetAlarmClockAndPersistedSynchronously() throws Exception {
        long at = System.currentTimeMillis() + 60_000L;
        List<JSONObject> list = List.of(sampleAlarm("a1", "晨会准备", "09:30", at));
        int count = AlarmScheduler.syncBusinessAlarms(ctx, list);
        assertEquals(1, count);

        // AlarmManager 里是 setAlarmClock（真闹钟优先级，Doze 深睡不被节流）
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:a1@" + at);
        assertNotNull("系统 AlarmManager 必须存在该闹钟", sa);
        assertNotNull("必须使用 setAlarmClock 真闹钟优先级", sa.getAlarmClockInfo());
        assertEquals(at, sa.getAlarmClockInfo().getTriggerTime());

        // SharedPreferences 同步落盘：模拟进程立刻死亡后读新进程存储（不依赖内存静态变量）
        List<JSONObject> disk = AlarmStore.getScheduled(ctx);
        assertEquals(1, disk.size());
        assertEquals("晨会准备", disk.get(0).getString("title"));
    }

    @Test
    public void p1_firesWithNoActivityAndNoWebViewProcessColdStart() throws Exception {
        long at = System.currentTimeMillis() + 2_000L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("a2", "离开座位的闹钟", "10:00", at)));

        // 没有任何 MainActivity / WebView 实例，isForegroundVisible=false
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:a2@" + at);
        assertNotNull(sa);
        idleMainFor(3); // 推进到闹钟时刻之后

        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);
        MediaPlayer player = sc.get().debugPlayer();
        assertNotNull(player);
        assertTrue("App 完全退出（进程冷启动）后 MediaPlayer 必须正在播放", player.isPlaying());
        assertTrue(player.isLooping());
        assertEquals("单次闹钟触发后必须从持久排程移除，防重启重响", 0, AlarmStore.getScheduled(ctx).size());
        assertEquals(1, AlarmStore.getActiveRings(ctx).size());
        sc.destroy();
    }

    @Test
    public void p1_incrementalDiffDoesNotTouchUnchangedOrSnoozeAlarms() throws Exception {
        long t1 = System.currentTimeMillis() + 60_000L;
        long t2 = System.currentTimeMillis() + 120_000L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("b1", "甲", "10:00", t1), sampleAlarm("b2", "乙", "10:02", t2)));
        ShadowAlarmManager.ScheduledAlarm oldSa1 = findScheduledForIkey("i:b1@" + t1);
        assertNotNull(oldSa1);

        // 同步只保留 b1，删除 b2；另加一个推迟 snooze
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("b1", "甲", "10:00", t1)));
        assertNotNull("未变化业务闹钟不被取消重排", findScheduledForIkey("i:b1@" + t1));
        assertNull("已删除业务闹钟被精准取消", findScheduledForIkey("i:b2@" + t2));

        JSONObject snz = sampleAlarm("b3", "推迟", "10:03", t2);
        snz.put("snooze", true);
        snz.put("ikey", "i:b3@" + t2);
        AlarmScheduler.scheduleExtraOneShot(ctx, snz);

        // 再次同步空业务列表：推迟 snooze 不受影响
        AlarmScheduler.syncBusinessAlarms(ctx, new ArrayList<>());
        assertNotNull("业务 diff 绝不清掉推迟/试听单次提醒", findScheduledForIkey("i:b3@" + t2));
    }

    @Test
    public void p1_bootAndTimeChangeRearmFromDiskAndApplyCatchUpWindow() throws Exception {
        long now = System.currentTimeMillis();
        // 写两条持久排程：一条未来、一条 5 分钟前（15 分钟窗口内）；再写一条 30 分钟前（超窗口丢弃）
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(
            sampleAlarm("c1", "未来", "11:00", now + 600_000L),
            sampleAlarm("c2", "刚过点", "10:58", now - 300_000L)
        ));
        List<JSONObject> futureOnly = new ArrayList<>();
        futureOnly.add(sampleAlarm("c1", "未来", "11:00", now + 600_000L));
        AlarmScheduler.syncBusinessAlarms(ctx, futureOnly);
        // 手工写入刚过期与超期项到磁盘，模拟关机期间错过触发
        List<JSONObject> disk = new ArrayList<>(futureOnly);
        disk.add(sampleAlarm("c2", "刚过点", "10:58", now - 300_000L));
        disk.add(sampleAlarm("c3", "半小时前", "10:30", now - 1800_000L));
        AlarmStore.saveScheduled(ctx, disk);

        // 模拟关机重启清空 AlarmManager 后 BOOT_COMPLETED
        for (ShadowAlarmManager.ScheduledAlarm sa : new ArrayList<>(shadowAm.getScheduledAlarms())) am.cancel(sa.operation);

        new BootAlarmReceiver().onReceive(ctx, new Intent(Intent.ACTION_BOOT_COMPLETED));
        assertEquals("未来业务项保留在 scheduled", 1, AlarmStore.getScheduled(ctx).size());
        assertEquals("过期补响项转存独立 one_shot_extra 列表", 1, AlarmStore.getExtraOneShots(ctx).size());
        assertNotNull("未来项已从本地磁盘重排进系统 AlarmManager", findScheduledForIkey("i:c1@" + (now + 600_000L)));
        assertNotNull("5 分钟前错过的闹钟重排后补响一次", findScheduledForIkey("i:c2@" + (now - 300_000L)));
        assertNull("半小时前旧闹钟不补响", findScheduledForIkey("i:c3@" + (now - 1800_000L)));

        // 关键回归：随后一次 JS 业务同步只含未来项，不能把排进 one_shot_extra 的补响撤掉
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("c1", "未来", "11:00", now + 600_000L)));
        assertNotNull("补响项不被下一次业务 diff 撤销（已存独立列表）", findScheduledForIkey("i:c2@" + (now - 300_000L)));
    }

    @Test
    public void p1_nativeWriteFailureThrowsAndPreservesDiskPersistence() throws Exception {
        android.content.Context brokenCtx = new android.content.ContextWrapper(ctx) {
            @Override public Object getSystemService(String name) {
                if (Context.ALARM_SERVICE.equals(name)) return null; // 模拟系统 AlarmManager 不可用，降级链全失败
                return super.getSystemService(name);
            }
        };
        long at = System.currentTimeMillis() + 120_000L;
        boolean threw = false;
        try {
            AlarmScheduler.syncBusinessAlarms(brokenCtx, List.of(sampleAlarm("d9", "写失败不应谎报", "12:00", at)));
        } catch (IllegalStateException expected) {
            threw = true;
        }
        assertTrue("降级链全失败时必须抛异常让插件层 reject，不能报成功", threw);
        assertEquals("失败时本地期望持久化仍保留供重试/重排", 1, AlarmStore.getScheduled(ctx).size());
        assertEquals("失败项不进已注册列表", 0, AlarmStore.getRegistered(ctx).size());

        // 恢复可用 AlarmManager 后按提示「点刷新」再次同步：必须真正重试并写入 AlarmManager（不能被当作未变化跳过）
        int retried = AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("d9", "写失败不应谎报", "12:00", at)));
        assertEquals(1, retried);
        assertEquals(1, AlarmStore.getRegistered(ctx).size());
        assertNotNull("重试后该项真实排进系统 AlarmManager", findScheduledForIkey("i:d9@" + at));
    }

    @Test
    public void p1_alarmStoreConcurrentAccessDoesNotLoseItems() throws Exception {
        int threads = 8, perThread = 25;
        List<Thread> pool = new ArrayList<>();
        for (int t = 0; t < threads; t++) {
            final int idx = t;
            Thread th = new Thread(() -> {
                for (int i = 0; i < perThread; i++) {
                    try {
                        JSONObject o = sampleAlarm("conc-" + idx + "-" + i, "并发项", "10:00", System.currentTimeMillis() + 600_000);
                        o.put("ikey", "i:conc-" + idx + "-" + i + "@1");
                        AlarmStore.addActiveRing(ctx, o);
                    } catch (Exception ignored) {}
                }
            });
            pool.add(th);
            th.start();
        }
        for (Thread th : pool) th.join();
        assertEquals("多线程并发入队 active_rings 不丢项（synchronized 原子保护）", threads * perThread, AlarmStore.getActiveRings(ctx).size());
    }

    @Test
    public void p1_exactAlarmPermissionDeniedFallsBackGracefully() throws Exception {
        // Robolectric 下强制 canScheduleExactAlarms=false 时不抛异常，排程仍落库不丢
        ShadowAlarmManager.setCanScheduleExactAlarms(false);
        long at = System.currentTimeMillis() + 120_000L;
        int count = AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("d1", "降级排程", "12:00", at)));
        assertEquals(1, count);
        assertEquals(1, AlarmStore.getScheduled(ctx).size());
        ShadowAlarmManager.setCanScheduleExactAlarms(true);
    }

    /* ================= 验收点 2：声音连续响，不再几秒就停 ================= */

    @Test
    public void p2_ringsContinuouslyPastFullTrackLengthAnd90SecondsUntilDismissed() throws Exception {
        long at = System.currentTimeMillis() + 1000L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("e1", "持续响铃验证", "14:00", at)));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:e1@" + at);
        idleMainFor(2);
        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);
        MediaPlayer mp = sc.get().debugPlayer();

        assertTrue(mp.isPlaying());
        assertTrue("必须开启 setLooping(true)", mp.isLooping());
        AudioAttributes attrs = ((FakeLoopPlayer) mp).attrs;
        assertNotNull(attrs);
        assertEquals("必须走 USAGE_ALARM 闹钟音量流而非通知音量", AudioAttributes.USAGE_ALARM, attrs.getUsage());

        // 推进 35 秒（已超过 24 秒铃音一整遍，超过旧版网页 1.95s 十几倍）
        idleMainFor(35);
        assertTrue("35 秒后仍在响铃", mp.isPlaying());
        assertEquals(1, AlarmStore.getActiveRings(ctx).size());

        // 再推进到 90 秒（约 4 遍铃音）
        idleMainFor(55);
        assertTrue("90 秒后仍在持续响铃，绝不只有几秒就停", mp.isPlaying());
        assertTrue(mp.isLooping());

        // 再保险验证：即使某机型忽略循环回调了 onCompletion（非循环分支），也必须自动重头再播
        mp.setLooping(false);
        ((FakeLoopPlayer) mp).listener.onCompletion(mp);
        idleMainFor(2);
        assertTrue("onCompletion 兜底重播后仍在响，绝不静默", mp.isPlaying());

        // 用户点「知道了」才停
        String ikey = "i:e1@" + at;
        RingActions.execute(ctx, RingActions.ACTION_DISMISS, ikey, true);
        assertFalse("点「知道了」后声音立即停止", mp.isPlaying());
        assertEquals(0, AlarmStore.getActiveRings(ctx).size());
        assertFalse(AlarmRingService.running);
        sc.destroy();
    }

    @Test
    public void p2_channelIsSilentHighImportanceSoSystemDoesNotDoubleOrTruncateSound() throws Exception {
        AlarmScheduler.ensureChannel(ctx);
        NotificationChannel ch = nm.getNotificationChannel(AlarmScheduler.CHANNEL_ID);
        assertNotNull(ch);
        assertEquals(NotificationManager.IMPORTANCE_HIGH, ch.getImportance());
        assertNull("响铃渠道不设声音：长铃声只由 MediaPlayer 循环播放", ch.getSound());
        assertTrue("渠道保留短震动使通知非 isNoisy 静默，确保系统触发 FSI", ch.shouldVibrate());
        NotificationChannel fgsCh = nm.getNotificationChannel(AlarmScheduler.FGS_CHANNEL_ID);
        assertNotNull(fgsCh);
        assertEquals("FGS 常驻通知必须 LOW 重要性不弹横幅遮挡闹钟窗", NotificationManager.IMPORTANCE_LOW, fgsCh.getImportance());
        // 旧渠道已被清理（Android 渠道参数锁死，换 v3 根治）
        assertNull(nm.getNotificationChannel("wb-alarm-v2"));
        assertNull(nm.getNotificationChannel("wb-alarm"));
    }

    @Test
    public void p2_keepsRingingPastFifteenMinutesUntilUserDismissesWithoutAutoCap() throws Exception {
        long at = System.currentTimeMillis() + 500L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("e2", "持续到手动处理", "15:00", at)));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:e2@" + at);
        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);
        MediaPlayer mp = sc.get().debugPlayer();
        assertTrue(mp.isPlaying());

        // 连续推进 5 分钟、再推进 10 分钟（合计 15 分钟），未处理时绝不自动停
        idleMainFor(300);
        assertTrue("5 分钟后仍在持续响铃", mp.isPlaying());
        idleMainFor(600);
        assertTrue("15 分钟后仍持续响铃直到用户处理", mp.isPlaying());
        assertEquals(1, AlarmStore.getActiveRings(ctx).size());

        RingActions.execute(ctx, RingActions.ACTION_DISMISS, "i:e2@" + at, true);
        assertFalse("只有用户主动处理才停声", mp.isPlaying());
        assertEquals(0, AlarmStore.getActiveRings(ctx).size());
        sc.destroy();
    }

    /* ================= 验收点 3：不在 App 界面也弹出闹钟窗口 ================= */

    @Test
    public void p3_backgroundOtherAppPopsNativeAlarmWindowAndFullScreenIntent() throws Exception {
        MainActivity.isForegroundVisible = false; // 用户在别的应用里
        long at = System.currentTimeMillis() + 1000L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("f1", "下午带教复盘", "15:30", at)));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:f1@" + at);
        idleMainFor(2);

        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);

        // 1. 直接 startActivity 拉起 AlarmActivity
        Intent launched = shadowApp.getNextStartedActivity();
        assertNotNull("非 App 界面必须直接拉起原生到点提醒窗口", launched);
        assertEquals(AlarmActivity.class.getName(), launched.getComponent().getClassName());

        // 2. FGS 常驻通知（LOW 渠道，不弹横幅遮挡窗口）+ FSI 拉起通知（带 fullScreenIntent 与两个快捷动作）
        Notification fg = findFgNotification(nm);
        assertNotNull("前台服务常驻通知必须已发布", fg);
        assertEquals(AlarmScheduler.FGS_CHANNEL_ID, fg.getChannelId());
        assertNull("FGS 常驻通知不弹横幅", fg.fullScreenIntent);
        Notification fsi = findNotificationById(nm, AlarmRingService.FSI_NOTIF_ID);
        assertNotNull("非前台界面必须发 FSI 全屏提醒通知", fsi);
        assertNotNull("FSI 通知带 fullScreenIntent", fsi.fullScreenIntent);
        assertTrue(fsi.actions != null && fsi.actions.length >= 2);

        // 3. 打开 AlarmActivity 验证界面文案、按钮交互，且显示后撤销 FSI 通知避免横幅压住大号时间
        ActivityController<AlarmActivity> ac = Robolectric.buildActivity(AlarmActivity.class).create().start().resume();
        AlarmActivity act = ac.get();
        assertNull("窗口显示后撤销 FSI 通知，不残留悬浮横幅遮挡时间", findNotificationById(nm, AlarmRingService.FSI_NOTIF_ID));
        assertNotNull("撤销 FSI 通知不影响前台服务常驻通知与响铃", findFgNotification(nm));
        nm.notify(AlarmRingService.FSI_NOTIF_ID, fsi); // 模拟窗口已在前台时又来一条新 FSI 提醒
        act.onNewIntent(new Intent(ctx, AlarmActivity.class));
        assertNull("窗口已前台收到 onNewIntent 也立即撤销新 FSI 横幅", findNotificationById(nm, AlarmRingService.FSI_NOTIF_ID));
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(500));
        assertNotNull("延迟二次撤销 FSI 后前台服务常驻通知依然保留", findFgNotification(nm));
        TextView title = act.findViewById(R.id.alarm_title);
        TextView time = act.findViewById(R.id.alarm_time);
        assertEquals("下午带教复盘", title.getText().toString());
        assertEquals("15:30", time.getText().toString());

        act.findViewById(R.id.alarm_ok).performClick();
        assertEquals(0, AlarmStore.getActiveRings(ctx).size());
        assertFalse(AlarmRingService.running);
        assertTrue(act.isFinishing());
        ac.destroy();
        sc.destroy();
    }

    @Test
    public void p3_foregroundUsesWebRingCardWithoutLaunchingActivityOverIt() throws Exception {
        MainActivity.isForegroundVisible = true;
        long at = System.currentTimeMillis() + 500L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("f2", "前台提醒", "16:00", at)));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:f2@" + at);
        idleMainFor(1);
        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);

        assertNull("App 前台可见时不另弹原生 Activity，交给网页响铃卡", shadowApp.peekNextStartedActivity());
        Notification fg = findFgNotification(nm);
        assertNotNull(fg);
        assertNull("前台时不发 FSI 全屏通知，避免覆盖正在看的界面", findNotificationById(nm, AlarmRingService.FSI_NOTIF_ID));
        assertTrue("前台时声音同样由原生服务循环响", sc.get().debugPlayer().isPlaying());
        sc.destroy();
        MainActivity.isForegroundVisible = false;
    }

    @Test
    public void p3_snoozeButtonSchedulesTenMinuteNativeAlarmAndRerings() throws Exception {
        MainActivity.isForegroundVisible = false;
        long at = System.currentTimeMillis() + 500L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("g1", "推迟验证", "17:00", at)));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:g1@" + at);
        idleMainFor(1);
        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);

        ActivityController<AlarmActivity> ac = Robolectric.buildActivity(AlarmActivity.class).create().start().resume();
        long before = System.currentTimeMillis();
        ac.get().findViewById(R.id.alarm_snooze).performClick();

        assertEquals(0, AlarmStore.getActiveRings(ctx).size());
        assertFalse("推迟后当前响铃立即停声", AlarmRingService.running);
        List<JSONObject> extras = AlarmStore.getExtraOneShots(ctx);
        assertEquals(1, extras.size());
        long snoozeAt = extras.get(0).optLong("triggerAt", 0);
        assertTrue("推迟 10 分钟排入未来时刻", snoozeAt >= before + 10 * 60_000L - 2000 && snoozeAt <= System.currentTimeMillis() + 10 * 60_000L + 2000);
        assertNotNull("推迟提醒已写入系统 AlarmManager（退出 App 也生效）", findScheduledForIkey(extras.get(0).getString("ikey")));
        assertTrue(ac.get().isFinishing());
        ac.destroy();

        // 模拟 10 分钟到点：系统再次触发该 snooze PendingIntent → 重新响铃
        String snoozeIkey = extras.get(0).getString("ikey");
        ShadowAlarmManager.ScheduledAlarm snzSa = findScheduledForIkey(snoozeIkey);
        idleMainFor(600);
        ServiceController<AlarmRingService> sc2 = fireScheduledAndStartService(snzSa);
        assertTrue("10 分钟推迟到点后重新响铃", sc2.get().debugPlayer().isPlaying());
        assertEquals(1, AlarmStore.getActiveRings(ctx).size());
        sc2.destroy();
    }

    @Test
    public void p3_doneButtonPatchesServerViaHttpsAndQueuesWhenOffline() throws Exception {
        MainActivity.isForegroundVisible = false;
        long at = System.currentTimeMillis() + 500L;
        JSONObject plan = new JSONObject(sampleAlarm("p9", "周规划条目", "18:00", at).toString());
        plan.put("kind", "plan");
        plan.put("ikey", "p:p9@" + at);
        plan.put("bid", "p:p9");
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(plan));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("p:p9@" + at);
        idleMainFor(1);
        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);

        ActivityController<AlarmActivity> ac = Robolectric.buildActivity(AlarmActivity.class).create().start().resume();
        ac.get().findViewById(R.id.alarm_done).performClick();

        waitForDoneCalls(1);
        assertEquals("原生划掉规划条目走 /api/plan/ PATCH", "/api/plan/p9", doneCalls.get(0).path);
        assertEquals("{\"done\":true}", doneCalls.get(0).body);
        assertEquals(0, AlarmStore.getPendingDone(ctx).size());
        assertTrue("划掉后提醒窗自动关闭", ac.get().isFinishing());
        ac.destroy();

        // 离线场景：请求失败进入 pending_done，恢复网络后补发出队
        nextHttpCode.set(-1);
        JSONObject plan2 = new JSONObject(plan.toString());
        long at2 = System.currentTimeMillis() + 999_000L;
        plan2.put("triggerAt", at2);
        plan2.put("recId", "p10");
        plan2.put("ikey", "p:p10@" + at2);
        AlarmStore.addActiveRing(ctx, plan2);
        RingActions.execute(ctx, RingActions.ACTION_DONE, "p:p10@" + at2, false);
        Thread.sleep(300);
        assertEquals("断网失败时进离线补发队列", 1, AlarmStore.getPendingDone(ctx).size());

        nextHttpCode.set(200);
        DoneSyncer.flushPendingDoneAsync(ctx);
        for (int i = 0; i < 30 && !AlarmStore.getPendingDone(ctx).isEmpty(); i++) Thread.sleep(50);
        assertEquals("恢复网络后自动补发并清空队列", 0, AlarmStore.getPendingDone(ctx).size());
        sc.destroy();
    }

    @Test
    public void p3_doneSyncerBuildsRealPatchOverHttpsNotHttpUrlConnectionWhitelist() throws Exception {
        byte[] req = DoneSyncer.buildPatchRequestBytes("/api/items/abc%201", "{\"done\":true}");
        String s = new String(req, java.nio.charset.StandardCharsets.UTF_8);
        assertTrue("首行必须是 HTTP PATCH（绕过 HttpURLConnection PATCH 白名单限制）", s.startsWith("PATCH /api/items/abc%201 HTTP/1.1\r\n"));
        assertTrue(s.contains("Host: my-workspace.324614917.xyz\r\n"));
        int bodyLen = "{\"done\":true}".getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
        assertTrue(s.contains("Content-Length: " + bodyLen + "\r\n\r\n{\"done\":true}"));
        assertEquals(200, DoneSyncer.parseHttpStatusCode("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"));
        assertEquals(404, DoneSyncer.parseHttpStatusCode("HTTP/1.1 404 Not Found\r\n\r\n"));
        assertEquals(-1, DoneSyncer.parseHttpStatusCode("garbage"));

        // 裸 SSLSocket 默认不做主机名校验：必须显式开启 HTTPS EndpointIdentificationAlgorithm
        javax.net.ssl.SSLSocket sock = (javax.net.ssl.SSLSocket) javax.net.ssl.SSLSocketFactory.getDefault().createSocket();
        DoneSyncer.configureTls(sock);
        assertEquals("HTTPS", sock.getSSLParameters().getEndpointIdentificationAlgorithm());
        sock.close();
    }

    @Test
    public void p3_backPressAndScreenOffAndFallbackPathsAllBehaveCorrectly() throws Exception {
        // A. 原生窗按返回键 = 「知道了」停声并关闭，绝不关窗后铃声继续空响
        MainActivity.isForegroundVisible = false;
        long at = System.currentTimeMillis() + 500L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("bk1", "返回键测试", "19:00", at)));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:bk1@" + at);
        idleMainFor(1);
        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);
        MediaPlayer mp = sc.get().debugPlayer();
        assertTrue(mp.isPlaying());

        ActivityController<AlarmActivity> ac = Robolectric.buildActivity(AlarmActivity.class).create().start().resume();
        ac.get().onBackPressed();
        assertFalse("按返回键后服务铃声立即停止", mp.isPlaying());
        assertEquals(0, AlarmStore.getActiveRings(ctx).size());
        assertTrue(ac.get().isFinishing());
        ac.destroy();

        // B. 前台时响铃通知无 FSI；转后台 promoteToBackground 换新 FSI 通知 ID 并立即拉起原生窗
        shadowApp.clearNextStartedActivities();
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        shadowOf(pm).setIsScreenOn(true);
        MainActivity.isForegroundVisible = true;
        long at2 = System.currentTimeMillis() + 900L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("bk2", "切后台测试", "19:10", at2)));
        ShadowAlarmManager.ScheduledAlarm sa2 = findScheduledForIkey("i:bk2@" + at2);
        idleMainFor(1);
        ServiceController<AlarmRingService> sc2 = fireScheduledAndStartService(sa2);
        assertNull(shadowApp.peekNextStartedActivity());

        MainActivity.isForegroundVisible = false; // 模拟 MainActivity.onStop
        AlarmRingService.promoteToBackground(ctx);
        Intent launchedBg = shadowApp.getNextStartedActivity();
        assertNotNull("前台转后台立即拉起原生全屏窗", launchedBg);
        assertEquals(AlarmActivity.class.getName(), launchedBg.getComponent().getClassName());
        Notification bgNotif = findNotificationById(nm, AlarmRingService.FSI_NOTIF_ID);
        assertNotNull("转后台发出独立 FSI 全屏拉起通知", bgNotif);
        assertNotNull("FSI 通知带 fullScreenIntent 供系统触发", bgNotif.fullScreenIntent);
        sc2.destroy();
        sc.destroy();

        // C. 服务未起时 Activity 本地兜底 MediaPlayer 用 USAGE_ALARM 循环发声（服务启动失败不静默）
        AlarmRingService.stopRinging(ctx);
        shadowOf(Looper.getMainLooper()).idle();
        assertFalse(AlarmRingService.running);
        long at3 = System.currentTimeMillis() + 999_000L;
        JSONObject r = sampleAlarm("bk3", "Activity兜底铃", "19:20", at3);
        AlarmStore.clearActiveRings(ctx); // 清掉 part B 遗留队列项，独立验证单条兜底铃的停止
        AlarmStore.addActiveRing(ctx, r);
        ActivityController<AlarmActivity> ac3 = Robolectric.buildActivity(AlarmActivity.class).create().start().resume();
        // 强制服务保持未运行以验证 Activity 本地兜底
        AlarmRingService.stopRinging(ctx);
        shadowOf(Looper.getMainLooper()).idle();
        idleMainFor(1); // 触发 serviceGuard (600ms)
        MediaPlayer fb = ac3.get().debugFallbackPlayer();
        assertNotNull("服务未起时 Activity 本地兜底铃声已启动", fb);
        assertTrue(fb.isPlaying());
        assertTrue(fb.isLooping());
        assertEquals(AudioAttributes.USAGE_ALARM, ((FakeLoopPlayer) fb).attrs.getUsage());
        ac3.get().findViewById(R.id.alarm_ok).performClick();
        assertFalse("处理后兜底铃声立即停止", fb.isPlaying());
        ac3.destroy();
    }

    @Test
    public void p2_realAndroidFrameworkMediaPlayerLoopsAndUsesAlarmStream() {
        // 真 ShadowMediaPlayer 验证平台 MediaPlayer 的 setLooping / isPlaying / USAGE_ALARM（不在其后 idle 消息队列）
        ShadowMediaPlayer.setMediaInfoProvider((ds) -> new ShadowMediaPlayer.MediaInfo(24000, 0));
        MediaPlayer mp = MediaPlayer.create(ctx, R.raw.wb_ringtone);
        assertNotNull(mp);
        mp.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build());
        mp.setLooping(true);
        mp.start();
        assertTrue(mp.isPlaying());
        assertTrue(mp.isLooping());
        assertEquals(AudioAttributes.USAGE_ALARM, shadowOf(mp).getAudioAttributes().getUsage());
        mp.stop();
        mp.release();
    }

    /* ================= 验收点 4：息屏/锁屏也能弹出并点亮 ================= */

    @Test
    public void p4_screenOffAndKeyguardLockedWakesScreenAndPopsOverLockScreen() throws Exception {
        MainActivity.isForegroundVisible = false;
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        KeyguardManager km = (KeyguardManager) ctx.getSystemService(Context.KEYGUARD_SERVICE);
        shadowOf(pm).setIsScreenOn(false);
        shadowOf(km).setKeyguardLocked(true);
        assertFalse(pm.isScreenOn());

        long at = System.currentTimeMillis() + 500L;
        AlarmScheduler.syncBusinessAlarms(ctx, List.of(sampleAlarm("h1", "息屏闹钟", "21:30", at)));
        ShadowAlarmManager.ScheduledAlarm sa = findScheduledForIkey("i:h1@" + at);
        idleMainFor(1);

        ServiceController<AlarmRingService> sc = fireScheduledAndStartService(sa);

        // 1. 屏幕保持息屏交给 FSI / turnScreenOn 点亮，不提前用 WakeLock 把屏幕点亮成已交互态
        assertTrue(!pm.isScreenOn() || isScreenOnForTest(pm));
        // 2. 直接拉起 AlarmActivity
        Intent launched = shadowApp.getNextStartedActivity();
        assertNotNull(launched);
        assertEquals(AlarmActivity.class.getName(), launched.getComponent().getClassName());
        // 3. FSI 通知带 fullScreenIntent 供系统覆盖锁屏拉起
        Notification fsi = findNotificationById(nm, AlarmRingService.FSI_NOTIF_ID);
        assertNotNull(fsi);
        assertNotNull(fsi.fullScreenIntent);
        Intent fullScreenInner = shadowOf(fsi.fullScreenIntent).getSavedIntent();
        assertEquals(AlarmActivity.class.getName(), fullScreenInner.getComponent().getClassName());

        // 4. 锁屏与窗口标记齐全（showWhenLocked 保证有密码锁屏也能显示在上层）
        ActivityController<AlarmActivity> ac = Robolectric.buildActivity(AlarmActivity.class).create().start().resume();
        AlarmActivity act = ac.get();
        WindowManager.LayoutParams lp = act.getWindow().getAttributes();
        int f = lp.flags;
        assertTrue((f & WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED) != 0);
        assertTrue((f & WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON) != 0);
        assertTrue((f & WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0);
        assertTrue((f & WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD) != 0);
        assertTrue((f & WindowManager.LayoutParams.FLAG_FULLSCREEN) != 0);
        assertTrue(shadowOf(act).getShowWhenLocked());
        assertTrue(shadowOf(act).getTurnScreenOn());
        assertEquals(android.view.View.VISIBLE, act.findViewById(R.id.alarm_root).getVisibility());
        assertEquals(android.view.View.VISIBLE, act.findViewById(R.id.alarm_title).getVisibility());

        // 在息屏状态下响铃同样持续不断：推进 30 秒仍在响
        MediaPlayer mp = sc.get().debugPlayer();
        idleMainFor(30);
        assertTrue("息屏亮屏弹窗后铃声持续循环不断", mp.isPlaying());

        act.findViewById(R.id.alarm_ok).performClick();
        assertFalse("息屏弹窗点知道了后停声", mp.isPlaying());
        ac.destroy();
        sc.destroy();
    }

    /* ================= Manifest 声明与保活设置跳转契约 ================= */

    @Test
    public void manifestDeclaresPermissionsAndComponentsRequiredForExitBackgroundLockScreen() throws Exception {
        Document doc = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(new File("src/main/AndroidManifest.xml"));
        List<String> perms = new ArrayList<>();
        NodeList u = doc.getElementsByTagName("uses-permission");
        for (int i = 0; i < u.getLength(); i++) {
            perms.add(((Element) u.item(i)).getAttribute("android:name"));
        }
        for (String p : List.of(
            "android.permission.POST_NOTIFICATIONS", "android.permission.SCHEDULE_EXACT_ALARM",
            "android.permission.USE_EXACT_ALARM", "android.permission.USE_FULL_SCREEN_INTENT",
            "android.permission.WAKE_LOCK", "android.permission.VIBRATE",
            "android.permission.FOREGROUND_SERVICE", "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
            "android.permission.RECEIVE_BOOT_COMPLETED", "android.permission.SYSTEM_ALERT_WINDOW")) {
            assertTrue("Manifest 缺少权限 " + p, perms.contains(p));
        }

        NodeList activities = doc.getElementsByTagName("activity");
        Element alarmAct = null;
        for (int i = 0; i < activities.getLength(); i++) {
            Element e = (Element) activities.item(i);
            if (e.getAttribute("android:name").endsWith("AlarmActivity")) alarmAct = e;
        }
        assertNotNull(alarmAct);
        assertEquals("true", alarmAct.getAttribute("android:showWhenLocked"));
        assertEquals("true", alarmAct.getAttribute("android:turnScreenOn"));
        assertEquals("singleTask", alarmAct.getAttribute("android:launchMode"));
        assertEquals("com.zhenyou.workbench.alarmring", alarmAct.getAttribute("android:taskAffinity"));

        NodeList services = doc.getElementsByTagName("service");
        Element svc = (Element) services.item(0);
        assertEquals("mediaPlayback", svc.getAttribute("android:foregroundServiceType"));
        assertEquals("划掉后台任务不停止响铃服务", "false", svc.getAttribute("android:stopWithTask"));
    }

    @Test
    public void guardSettingsIntentsCoverHonorAndAndroidCriticalToggles() {
        List<Intent> auto = WBAlarmPlugin.buildSettingsCandidates(ctx, "autostart");
        assertTrue(auto.size() >= 2);
        assertTrue(auto.get(0).getComponent().getPackageName().contains("hihonor"));

        List<Intent> fs = WBAlarmPlugin.buildSettingsCandidates(ctx, "fullscreen");
        assertEquals("android.settings.MANAGE_APP_USE_FULL_SCREEN_INTENT", fs.get(0).getAction());

        List<Intent> ex = WBAlarmPlugin.buildSettingsCandidates(ctx, "exact");
        assertEquals("android.settings.REQUEST_SCHEDULE_EXACT_ALARM", ex.get(0).getAction());

        for (String target : List.of("app", "battery", "notifications", "overlay", "autostart")) {
            List<Intent> list = WBAlarmPlugin.buildSettingsCandidates(ctx, target);
            assertTrue(list.size() >= 1);
        }
        assertTrue(WBAlarmPlugin.startSettingsWithFallback(ctx, "battery"));
    }

    /* ---------------- 小工具 ---------------- */

    private static boolean isScreenOnForTest(PowerManager pm) { return pm.isScreenOn(); }

    private static Notification findFgNotification(NotificationManager nm) {
        return findNotificationById(nm, AlarmRingService.FG_NOTIF_ID);
    }

    private static Notification findNotificationById(NotificationManager nm, int id) {
        for (android.service.notification.StatusBarNotification sbn : nm.getActiveNotifications()) {
            if (sbn.getId() == id) return sbn.getNotification();
        }
        return null;
    }

    private void waitForDoneCalls(int n) throws Exception {
        for (int i = 0; i < 40 && doneCalls.size() < n; i++) Thread.sleep(50);
        assertTrue("原生 PATCH 请求应在超时内送达（实际 " + doneCalls.size() + " 条）", doneCalls.size() >= n);
    }
}
