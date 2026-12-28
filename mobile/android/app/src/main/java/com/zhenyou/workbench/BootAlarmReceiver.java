package com.zhenyou.workbench;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 开机、覆盖安装新版本、系统改时间/时区后重排闹钟：全部读本地 SharedPreferences，不依赖 App 打开或联网。
 */
public class BootAlarmReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        String a = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(a)
            || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)
            || Intent.ACTION_TIME_CHANGED.equals(a)
            || Intent.ACTION_TIMEZONE_CHANGED.equals(a)) {
            AlarmScheduler.rearmAfterTimeChange(context, System.currentTimeMillis());
        }
    }
}
