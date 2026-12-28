package com.zhenyou.workbench;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import org.json.JSONObject;

/**
 * 「顺手划掉完成」原生 HTTPS PATCH 补发器。
 * 为什么不用 HttpURLConnection：ADR-0012 已实测安卓 HttpURLConnection.setRequestMethod 白名单不含 PATCH，
 * 原生闹钟 Activity 在 WebView 不在场时仍需划掉，因此用 SSLSocket 直接写标准 HTTPS PATCH 报文，零第三方依赖。
 * 失败进 AlarmStore pending_done 队列，联网或下次同步时自动补发；404 视为对象已不存在，出队不卡死。
 */
public final class DoneSyncer {
    private static final String HOST = "my-workspace.324614917.xyz";
    private static final int PORT = 443;

    private DoneSyncer() {}

    public static String pathFor(String kind, String recId) {
        String prefix = "plan".equals(kind) ? "/api/plan/" : "/api/items/";
        try {
            return prefix + URLEncoder.encode(recId, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return prefix + recId;
        }
    }

    public static byte[] buildPatchRequestBytes(String path, String jsonBody) throws Exception {
        byte[] body = jsonBody.getBytes(StandardCharsets.UTF_8);
        String header = "PATCH " + path + " HTTP/1.1\r\n"
            + "Host: " + HOST + "\r\n"
            + "Content-Type: application/json; charset=utf-8\r\n"
            + "Accept: application/json\r\n"
            + "User-Agent: WB-Workbench-Android/1.4\r\n"
            + "Connection: close\r\n"
            + "Content-Length: " + body.length + "\r\n\r\n";
        byte[] headBytes = header.getBytes(StandardCharsets.UTF_8);
        byte[] out = new byte[headBytes.length + body.length];
        System.arraycopy(headBytes, 0, out, 0, headBytes.length);
        System.arraycopy(body, 0, out, headBytes.length, body.length);
        return out;
    }

    public static int parseHttpStatusCode(String headerBlock) {
        if (headerBlock == null) return -1;
        String firstLine = headerBlock.split("\r?\n")[0].trim();
        String[] parts = firstLine.split(" ");
        if (parts.length < 2 || !parts[0].startsWith("HTTP/")) return -1;
        try {
            return Integer.parseInt(parts[1]);
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    /** 返回 HTTP 状态码；网络/TLS 异常返回 -1。纯函数式 IO，便于单测 Mock */
    interface PatchTransport {
        int patch(String path, String body) throws Exception;
    }

    /** 开启标准 HTTPS 主机名校验（裸 SSLSocket 默认不做 hostname verification，必须显式设置） */
    static void configureTls(SSLSocket socket) {
        SSLParameters params = socket.getSSLParameters();
        params.setEndpointIdentificationAlgorithm("HTTPS");
        socket.setSSLParameters(params);
    }

    public static int httpsPatch(String path, String jsonBody) {
        SSLSocket socket = null;
        try {
            SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
            socket = (SSLSocket) factory.createSocket();
            socket.connect(new InetSocketAddress(HOST, PORT), 8000);
            socket.setSoTimeout(8000);
            configureTls(socket);
            socket.startHandshake();

            byte[] req = buildPatchRequestBytes(path, jsonBody);
            OutputStream os = socket.getOutputStream();
            os.write(req);
            os.flush();

            String headers = readHeaders(socket.getInputStream());
            return parseHttpStatusCode(headers);
        } catch (Exception e) {
            return -1;
        } finally {
            if (socket != null) {
                try { socket.close(); } catch (Exception ignored) {}
            }
        }
    }

    private static String readHeaders(InputStream in) throws Exception {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int state = 0;
        while (buf.size() < 16384) {
            int b = in.read();
            if (b < 0) break;
            buf.write(b);
            if ((state == 0 || state == 2) && b == '\r') state++;
            else if ((state == 1 || state == 3) && b == '\n') state++;
            else if (state == 4) break;
            else state = (b == '\r') ? 1 : 0;
            if (state == 4) break;
        }
        return new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private static PatchTransport transport = new PatchTransport() {
        @Override public int patch(String path, String body) { return httpsPatch(path, body); }
    };

    public static void setTransportForTest(PatchTransport t) {
        transport = t == null ? new PatchTransport() {
            @Override public int patch(String path, String body) { return httpsPatch(path, body); }
        } : t;
    }

    public static void markDoneAsync(final Context ctx, String kind, final String recId) {
        if (recId == null || recId.isEmpty()) return;
        final Context app = ctx.getApplicationContext();
        new Thread(new Runnable() {
            @Override public void run() {
                String path = pathFor(kind, recId);
                int code = -1;
                try { code = transport.patch(path, "{\"done\":true}"); } catch (Exception ignored) {}
                if ((code >= 200 && code < 300) || code == 404) {
                    AlarmStore.removePendingDone(app, kind, recId);
                } else {
                    AlarmStore.addPendingDone(app, kind, recId);
                }
                WBAlarmPlugin.emitFeedRefresh(app);
            }
        }, "wb-done-sync").start();
    }

    public static void flushPendingDoneAsync(final Context ctx) {
        final List<JSONObject> list = AlarmStore.getPendingDone(ctx);
        if (list.isEmpty()) return;
        final Context app = ctx.getApplicationContext();
        new Thread(new Runnable() {
            @Override public void run() {
                for (JSONObject o : list) {
                    String kind = AlarmStore.str(o, "kind", "item");
                    String recId = AlarmStore.str(o, "recId", "");
                    try {
                        int code = transport.patch(pathFor(kind, recId), "{\"done\":true}");
                        if ((code >= 200 && code < 300) || code == 404) {
                            AlarmStore.removePendingDone(app, kind, recId);
                        }
                    } catch (Exception ignored) {}
                }
            }
        }, "wb-done-flush").start();
    }
}
