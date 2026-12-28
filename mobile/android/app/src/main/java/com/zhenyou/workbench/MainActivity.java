package com.zhenyou.workbench;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    /**
     * 主界面是否处于 started（用户可见）状态：用 onStart/onStop 而非 onPause/onResume，
     * 避免半透明权限弹窗触发 onPause 时被误判成后台而叠弹原生全屏窗。
     * 息屏与切后台由 isMainAppVisible（叠加 PowerManager.isInteractive）与 onStop 双重覆盖。
     */
    public static volatile boolean isForegroundVisible = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 必须在 super.onCreate 之前注册：BridgeActivity 在 super.onCreate 里构建 Bridge 并生成插件注入 JS
        registerPlugin(WBAlarmPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onStart() {
        super.onStart();
        isForegroundVisible = true;
        WBAlarmPlugin.emitRingState(this);
    }

    @Override
    public void onStop() {
        isForegroundVisible = false;
        // 真正离开前台界面（切别的应用 / 按 Home / 息屏进锁屏）：正在响铃则切全屏窗与新 FSI 通知
        AlarmRingService.promoteToBackground(this);
        super.onStop();
    }

    @Override
    public void onDestroy() {
        if (isFinishing()) isForegroundVisible = false;
        super.onDestroy();
    }
}
