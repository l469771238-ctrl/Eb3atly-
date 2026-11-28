package com.eb3atly.recorder;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;

/**
 * Native recorder with pause/resume that keeps working in the background.
 * Audio is written as ADTS AAC while it is recorded (see AdtsRecorderEngine), so a
 * recording that is cut off by a crash is not lost.
 *
 * JS API: start, pause, resume, stop, status, listOrphans, deleteOrphan,
 * plus checkPermissions / requestPermissions from the base Plugin.
 *
 * The engine is kept in static fields, not in this instance. Android can destroy the
 * Activity (and this plugin object) while the app is in the background; the recording
 * keeps going because the foreground service keeps the process alive.
 */
@CapacitorPlugin(
    name = "AudioRecorder",
    permissions = { @Permission(alias = AudioRecorderPlugin.MIC, strings = { Manifest.permission.RECORD_AUDIO }) }
)
public class AudioRecorderPlugin extends Plugin {

    static final String MIC = "microphone";
    static final String EVENT_INTERRUPTED = "recordingInterrupted";
    static final String EVENT_STOPPED = "recordingStopped";
    static final String DIR = "rec-tmp";
    static final String MIME = "audio/aac";
    private static final long FINISH_TIMEOUT_MS = 8000;

    // All of the following are guarded by synchronized (AudioRecorderPlugin.class).
    private static AdtsRecorderEngine engine;   // the recording in progress, if any
    private static JSObject pendingResult;      // finished recording that JS has not collected yet
    private static String pendingPath;
    private static long pendingMs = 0;

    private static Context appContext;
    private static AudioRecorderPlugin active;  // the plugin object of the current Activity, if any
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    @Override
    public void load() {
        super.load();
        active = this;
        appContext = getContext().getApplicationContext();
        boolean idle;
        synchronized (AudioRecorderPlugin.class) { idle = engine == null && pendingResult == null; }
        // Old MP4 temp files from the previous version cannot be recovered; remove them.
        if (idle) deleteOldMp4(appContext);
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState(MIC) != PermissionState.GRANTED) {
            requestPermissionForAlias(MIC, call, "startAfterPermission");
            return;
        }
        startInternal(call);
    }

    @PermissionCallback
    private void startAfterPermission(PluginCall call) {
        if (getPermissionState(MIC) != PermissionState.GRANTED) {
            call.reject("Microphone permission was not granted", "MISSING_PERMISSION");
            return;
        }
        startInternal(call);
    }

    private void startInternal(PluginCall call) {
        synchronized (AudioRecorderPlugin.class) {
            if (engine != null) {
                call.reject("A recording is already in progress", "ALREADY_RECORDING");
                return;
            }
        }
        File file = null;
        AdtsRecorderEngine e = null;
        try {
            File dir = recDir(getContext());
            if (!dir.exists() && !dir.mkdirs()) {
                call.reject("Could not create the recording folder", "FAILED_TO_RECORD");
                return;
            }
            file = new File(dir, "rec_" + System.currentTimeMillis() + AdtsRecorderEngine.EXTENSION);
            e = new AdtsRecorderEngine(file, AudioRecorderPlugin::onInterrupted);

            // The foreground service must be running before the mic is opened in the background.
            ContextCompat.startForegroundService(getContext(), new Intent(getContext(), AudioRecorderService.class));
            e.begin();

            synchronized (AudioRecorderPlugin.class) {
                engine = e;
                pendingResult = null;
                pendingPath = null;
                pendingMs = 0;
            }
            resolveValue(call, true);
        } catch (Exception ex) {
            if (e != null) e.abort();
            else if (file != null) file.delete();
            stopService(getContext());
            call.reject("Could not start recording: " + ex.getMessage(), "FAILED_TO_RECORD");
        }
    }

    @PluginMethod
    public void pause(PluginCall call) {
        AdtsRecorderEngine e;
        synchronized (AudioRecorderPlugin.class) { e = engine; }
        if (e == null) {
            call.reject("No recording in progress", "RECORDING_HAS_NOT_STARTED");
            return;
        }
        if (e.isPaused()) {
            resolveValue(call, false);
            return;
        }
        e.pause();
        resolveValue(call, true);
    }

    @PluginMethod
    public void resume(PluginCall call) {
        AdtsRecorderEngine e;
        synchronized (AudioRecorderPlugin.class) { e = engine; }
        if (e == null) {
            call.reject("No recording in progress", "RECORDING_HAS_NOT_STARTED");
            return;
        }
        if (!e.isPaused()) {
            resolveValue(call, false);
            return;
        }
        e.resume();
        resolveValue(call, true);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        AdtsRecorderEngine e;
        synchronized (AudioRecorderPlugin.class) {
            e = engine;
            if (e == null && pendingResult != null) {
                JSObject out = new JSObject();
                out.put("value", pendingResult);
                pendingResult = null;
                pendingPath = null;
                pendingMs = 0;
                call.resolve(out);
                return;
            }
        }
        if (e == null) {
            call.reject("No recording in progress", "RECORDING_HAS_NOT_STARTED");
            return;
        }
        e.requestStop();
        e.awaitFinish(FINISH_TIMEOUT_MS);
        synchronized (AudioRecorderPlugin.class) {
            if (engine == e) engine = null;
            pendingResult = null;
            pendingPath = null;
            pendingMs = 0;
        }
        stopService(getContext());
        JSObject value = toResult(e);
        if (value == null) {
            call.reject("Recording stopped too early", "EMPTY_RECORDING");
            return;
        }
        JSObject out = new JSObject();
        out.put("value", value);
        call.resolve(out);
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject out = new JSObject();
        String st;
        long ms = 0;
        synchronized (AudioRecorderPlugin.class) {
            if (engine != null) {
                st = engine.isPaused() ? "PAUSED" : "RECORDING";
                ms = engine.durationMs();
            } else if (pendingResult != null) {
                st = "INTERRUPTED";
                ms = pendingMs;
            } else {
                st = "NONE";
            }
        }
        out.put("status", st);
        out.put("msDuration", ms);
        call.resolve(out);
    }

    /** Recordings left in the temp folder by a process that was killed (not collected by JS). */
    @PluginMethod
    public void listOrphans(PluginCall call) {
        String skip;
        synchronized (AudioRecorderPlugin.class) {
            skip = pendingPath;
            if (engine != null) skip = engine.file().getAbsolutePath();
        }
        JSArray arr = new JSArray();
        File[] files = recDir(getContext()).listFiles();
        if (files != null) {
            for (File f : files) {
                if (!f.getName().endsWith(AdtsRecorderEngine.EXTENSION) || f.length() == 0) continue;
                if (f.getAbsolutePath().equals(skip)) continue;
                long ms = AdtsRecorderEngine.scanDurationMs(f);
                if (ms <= 0) continue;
                JSObject o = new JSObject();
                o.put("path", f.getAbsolutePath());
                o.put("msDuration", ms);
                arr.put(o);
            }
        }
        JSObject out = new JSObject();
        out.put("files", arr);
        call.resolve(out);
    }

    /** Removes a recovered file after JS has saved it. Only files inside the temp folder are allowed. */
    @PluginMethod
    public void deleteOrphan(PluginCall call) {
        String p = call.getString("path", "");
        File f = new File(p);
        String dirPath = recDir(getContext()).getAbsolutePath() + File.separator;
        if (!f.getAbsolutePath().startsWith(dirPath) || !f.getName().endsWith(AdtsRecorderEngine.EXTENSION)) {
            call.reject("Not a recording file", "BAD_PATH");
            return;
        }
        f.delete();
        resolveValue(call, true);
    }

    // Builds the JS result for a finished recording, or null when nothing usable was captured.
    private static JSObject toResult(AdtsRecorderEngine e) {
        if (!e.hasResult()) return null;
        JSObject v = new JSObject();
        v.put("path", e.file().getAbsolutePath());
        v.put("msDuration", e.durationMs());
        v.put("mimeType", MIME);
        return v;
    }

    // Runs on the recording thread when the mic stopped by itself (e.g. a phone call took it).
    // The recording is kept and JS collects it later with stop() or status().
    static void onInterrupted(AdtsRecorderEngine e) {
        synchronized (AudioRecorderPlugin.class) {
            if (engine != e) return;
            engine = null;
            JSObject v = toResult(e);
            if (v != null) {
                pendingResult = v;
                pendingPath = e.file().getAbsolutePath();
                pendingMs = e.durationMs();
            }
        }
        Context ctx = appContext;
        if (ctx != null) stopService(ctx);
        notifyJs(EVENT_INTERRUPTED);
    }

    // Called by the notification's "إيقاف وحفظ" button. The recording is saved; JS collects it later.
    static void stopFromNotification(Context ctx) {
        AdtsRecorderEngine e;
        synchronized (AudioRecorderPlugin.class) { e = engine; }
        if (e == null) return;
        e.requestStop();
        e.awaitFinish(FINISH_TIMEOUT_MS);
        synchronized (AudioRecorderPlugin.class) {
            if (engine == e) engine = null;
            JSObject v = toResult(e);
            pendingResult = v;
            pendingPath = v == null ? null : e.file().getAbsolutePath();
            pendingMs = e.durationMs();
        }
        stopService(ctx);
        notifyJs(EVENT_STOPPED);
    }

    private static void notifyJs(final String event) {
        final AudioRecorderPlugin a = active;
        MAIN.post(() -> {
            if (a != null) a.notifyListeners(event, new JSObject());
        });
    }

    private void resolveValue(PluginCall call, boolean value) {
        JSObject out = new JSObject();
        out.put("value", value);
        call.resolve(out);
    }

    private static File recDir(Context ctx) {
        return new File(ctx.getCacheDir(), DIR);
    }

    private static void stopService(Context ctx) {
        if (ctx != null) ctx.stopService(new Intent(ctx, AudioRecorderService.class));
    }

    private static void deleteOldMp4(Context ctx) {
        File[] files = recDir(ctx).listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.getName().endsWith(".m4a")) f.delete();
        }
    }

    @Override
    protected void handleOnDestroy() {
        // Do NOT stop the recording here: the Activity can be destroyed while the recording must go on.
        if (active == this) active = null;
        super.handleOnDestroy();
    }
}
