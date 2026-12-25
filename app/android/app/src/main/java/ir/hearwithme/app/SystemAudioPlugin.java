package ir.hearwithme.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Build;

import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * What only the app can do, exposed to the web page as `Capacitor.Plugins.SystemAudio`.
 *
 * A phone browser cannot hand a page another app's sound. Android 10+ can, to an app
 * the person allows: this plugin asks, then runs {@link CaptureService}, which encodes
 * what is playing as AAC and feeds the room's screen-off relay with it, as a desktop
 * browser host does. No guest can tell the difference.
 *
 * It also keeps a listening guest alive in the background ({@link ListenService}).
 */
@CapacitorPlugin(
    name = "SystemAudio",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" })
    }
)
public class SystemAudioPlugin extends Plugin {

    // The page's startCapture call, answered once the service says how it went.
    private PluginCall starting;

    private final CaptureService.Listener fromCapture = new CaptureService.Listener() {
        @Override
        public void onLevel(float level) {
            JSObject data = new JSObject();
            data.put("level", level);
            notifyListeners("level", data);
        }

        @Override
        public void onState(String state, String detail) {
            PluginCall call = starting;
            if (call != null && ("capturing".equals(state) || "failed".equals(state))) {
                starting = null;
                if ("failed".equals(state)) {
                    call.reject(detail, "failed");
                } else {
                    JSObject ok = new JSObject();
                    ok.put("started", true);
                    call.resolve(ok);
                }
            }
            JSObject data = new JSObject();
            data.put("state", state);
            data.put("detail", detail);
            notifyListeners("captureState", data);
        }
    };

    @Override
    public void load() { CaptureService.listener = fromCapture; }

    // The next activity's plugin may already have taken over.
    @Override
    protected void handleOnDestroy() {
        if (CaptureService.listener == fromCapture) CaptureService.listener = null;
    }

    /**
     * Whether this device can share other apps' sound at all (Android 10+), and the
     * share that is running, if any. A page that had to be loaded again has lost who
     * it was in the room; with this it goes back to being the same host.
     */
    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject result = new JSObject();
        result.put("available", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q);
        result.put("sdk", Build.VERSION.SDK_INT);
        result.put("oneApp", Build.VERSION.SDK_INT >= 34);
        CaptureService.Host host = CaptureService.host;
        result.put("capturing", host != null);
        if (host != null) {
            result.put("roomId", host.roomId);
            result.put("clientId", host.clientId);
            result.put("secret", host.secret);
        }
        call.resolve(result);
    }

    /**
     * Start sharing. Needs { origin, roomId, clientId, secret }, takes { bitrate, oneApp }.
     * Resolves once sound is being captured; rejects with "unsupported", "denied" (the
     * person said no at any step) or "failed" (the phone could not).
     */
    @PluginMethod
    public void startCapture(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("Android 10 or later is needed to share other apps' sound", "unsupported");
            return;
        }
        if (call.getString("roomId") == null || call.getString("clientId") == null || call.getString("secret") == null) {
            call.reject("roomId, clientId and secret are required", "bad-arguments");
            return;
        }
        // Playback capture is granted through the microphone permission, even though
        // no microphone is used. The notification is how the person sees and stops the
        // capture; it is asked for along the way and not required. Both in one request:
        // Android drops a second one made while the first is on the screen.
        boolean microphone = getPermissionState("microphone") != PermissionState.GRANTED;
        boolean notifications = Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") == PermissionState.PROMPT;
        if (microphone && notifications) {
            requestPermissionForAliases(new String[] { "microphone", "notifications" }, call, "afterPermissions");
        } else if (microphone || notifications) {
            requestPermissionForAlias(microphone ? "microphone" : "notifications", call, "afterPermissions");
        } else {
            askForProjection(call);
        }
    }

    @PermissionCallback
    private void afterPermissions(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Permission to record audio was refused", "denied");
            return;
        }
        askForProjection(call);
    }

    private void askForProjection(PluginCall call) {
        MediaProjectionManager manager =
            (MediaProjectionManager) getContext().getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        // While the whole screen is captured, Android 15+ hides what notifications say. A
        // capture of one app is spared that (SystemUI's SensitiveNotificationProtection-
        // Controller), and playback capture does not look at which app was picked, so the
        // sound is the same. It is one more thing to choose, so only for who asks.
        Intent ask = Build.VERSION.SDK_INT < 34 ? manager.createScreenCaptureIntent()
            : manager.createScreenCaptureIntent(Boolean.TRUE.equals(call.getBoolean("oneApp", false))
                ? MediaProjectionConfig.createConfigForUserChoice()
                : MediaProjectionConfig.createConfigForDefaultDisplay());
        startActivityForResult(call, ask, "afterProjection");
    }

    @ActivityCallback
    private void afterProjection(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Sharing was not allowed", "denied");
            return;
        }
        Intent service = new Intent(getContext(), CaptureService.class);
        service.putExtra(CaptureService.EXTRA_RESULT_CODE, result.getResultCode());
        service.putExtra(CaptureService.EXTRA_RESULT_DATA, result.getData());
        service.putExtra(CaptureService.EXTRA_ORIGIN, call.getString("origin", "https://hearwithme.ir"));
        service.putExtra(CaptureService.EXTRA_ROOM, call.getString("roomId"));
        service.putExtra(CaptureService.EXTRA_CLIENT, call.getString("clientId"));
        service.putExtra(CaptureService.EXTRA_SECRET, call.getString("secret"));
        CaptureService.wantedBitrate = call.getInt("bitrate", 128000);
        starting = call;
        try {
            ContextCompat.startForegroundService(getContext(), service);
        } catch (RuntimeException e) {
            starting = null;
            call.reject(String.valueOf(e.getMessage()), "failed");
        }
    }

    @PluginMethod
    public void stopCapture(PluginCall call) {
        if (CaptureService.host != null) {
            Intent stop = new Intent(getContext(), CaptureService.class);
            stop.setAction(CaptureService.ACTION_STOP);
            try {
                getContext().startService(stop);
            } catch (IllegalStateException e) {
                // Refused from the background. Its own notification still stops it.
            }
        }
        call.resolve();
    }

    /** The host changed the quality while sharing: { bitrate }. */
    @PluginMethod
    public void setQuality(PluginCall call) {
        CaptureService.wantedBitrate = call.getInt("bitrate", 128000);
        call.resolve();
    }

    /** What pages from before 0.8 still call. The service knows by itself who listens. */
    @PluginMethod
    public void setUploading(PluginCall call) { call.resolve(); }

    /** A listening guest: a media notification keeps the process alive when locked. */
    @PluginMethod
    public void keepListening(PluginCall call) {
        boolean on = call.getBoolean("on", false);
        Intent intent = new Intent(getContext(), ListenService.class);
        if (on) {
            if (!ListenService.running) {
                intent.putExtra(ListenService.EXTRA_TITLE, call.getString("title", "Hear With Me"));
                try {
                    ContextCompat.startForegroundService(getContext(), intent);
                } catch (RuntimeException e) {
                    // Android 12+ refuses this while the app is in the background
                    // (a guest reconnecting with the screen off). The page's own
                    // <audio> keeps playing; only the notification is missed.
                }
            }
        } else {
            getContext().stopService(intent);
        }
        call.resolve();
    }

    /**
     * Ask for the notification permission (Android 13+) ahead of time, so the first
     * guest to arrive while the host is in another app is not lost to a missing grant.
     */
    @PluginMethod
    public void requestAlertPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") == PermissionState.PROMPT) {
            requestPermissionForAlias("notifications", call, "afterAlertPermission");
            return;
        }
        call.resolve();
    }

    @PermissionCallback
    private void afterAlertPermission(PluginCall call) {
        call.resolve();
    }

    /**
     * Room news for a host who is in another app: someone arrived, someone reacted.
     * Takes { title, body, tag }; a newer one with the same tag replaces the older.
     */
    @PluginMethod
    public void notify(PluginCall call) {
        RoomNews.post(getContext(), call.getString("title", "Hear With Me"), call.getString("body", ""), call.getString("tag", "room"));
        call.resolve();
    }
}
