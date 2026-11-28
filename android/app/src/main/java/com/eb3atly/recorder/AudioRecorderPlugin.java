package com.eb3atly.recorder;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.SystemClock;
import androidx.core.content.ContextCompat;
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
 * Native AAC (m4a) recorder with pause/resume that keeps working in the background.
 * JS API: start, pause, resume, stop, status, plus checkPermissions / requestPermissions.
 *
 * The recorder is kept in static fields, not in this instance. Android can destroy the
 * Activity (and this plugin object) while the app is in the background; the recording
 * keeps going because the foreground service keeps the process alive. When the app is
 * opened again, JS calls status() and picks the recording up where it was.
 */
@CapacitorPlugin(
    name = "AudioRecorder",
    permissions = { @Permission(alias = AudioRecorderPlugin.MIC, strings = { Manifest.permission.RECORD_AUDIO }) }
)
public class AudioRecorderPlugin extends Plugin {

    static final String MIC = "microphone";
    static final String EVENT_INTERRUPTED = "recordingInterrupted";
    static final String EVENT_STOPPED = "recordingStopped";

    private static MediaRecorder recorder;
    private static File currentFile;
    private static long accumulatedMs = 0;   // time recorded before the last pause
    private static long segmentStartMs = 0;  // when the current (unpaused) segment started
    private static boolean paused = false;
    private static long lastCapturedMs = 0;
    // Set when the recording was finished without JS asking for it (system stopped the mic,
    // or the notification's Stop button). JS collects it with stop() or status().
    private static JSObject pendingResult;
    private static long pendingMs = 0;
    private static Context appContext;
    private static AudioRecorderPlugin active; // the plugin object of the current Activity, if any

    @Override
    public void load() {
        super.load();
        active = this;
        appContext = getContext().getApplicationContext();
        // Temp files from an earlier process that nobody is going to collect.
        if (recorder == null && pendingResult == null) deleteOldTemp(appContext);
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
        if (recorder != null) {
            call.reject("A recording is already in progress", "ALREADY_RECORDING");
            return;
        }
        try {
            File dir = new File(getContext().getCacheDir(), "rec-tmp");
            if (!dir.exists() && !dir.mkdirs()) {
                call.reject("Could not create the recording folder", "FAILED_TO_RECORD");
                return;
            }
            File file = new File(dir, "rec_" + System.currentTimeMillis() + ".m4a");

            MediaRecorder mr = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                ? new MediaRecorder(getContext())
                : new MediaRecorder();
            mr.setAudioSource(MediaRecorder.AudioSource.MIC);
            mr.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            mr.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            mr.setAudioEncodingBitRate(128000);
            mr.setAudioSamplingRate(44100);
            mr.setAudioChannels(1);
            mr.setOutputFile(file.getAbsolutePath());
            mr.prepare();

            // The foreground service must be running before the mic is opened in the background.
            ContextCompat.startForegroundService(getContext(), new Intent(getContext(), AudioRecorderService.class));
            mr.start();

            mr.setOnErrorListener((rec, what, extra) -> onRecorderFailed());

            recorder = mr;
            currentFile = file;
            accumulatedMs = 0;
            segmentStartMs = SystemClock.elapsedRealtime();
            paused = false;
            pendingResult = null;
            pendingMs = 0;

            JSObject out = new JSObject();
            out.put("value", true);
            call.resolve(out);
        } catch (Exception e) {
            releaseRecorder();
            stopService(getContext());
            call.reject("Could not start recording: " + e.getMessage(), "FAILED_TO_RECORD");
        }
    }

    @PluginMethod
    public void pause(PluginCall call) {
        if (recorder == null) {
            call.reject("No recording in progress", "RECORDING_HAS_NOT_STARTED");
            return;
        }
        if (paused) {
            resolveValue(call, false);
            return;
        }
        try {
            recorder.pause();
            accumulatedMs += SystemClock.elapsedRealtime() - segmentStartMs;
            paused = true;
            resolveValue(call, true);
        } catch (Exception e) {
            call.reject("Pause failed: " + e.getMessage(), "NOT_SUPPORTED_OS_VERSION");
        }
    }

    @PluginMethod
    public void resume(PluginCall call) {
        if (recorder == null) {
            call.reject("No recording in progress", "RECORDING_HAS_NOT_STARTED");
            return;
        }
        if (!paused) {
            resolveValue(call, false);
            return;
        }
        try {
            recorder.resume();
            segmentStartMs = SystemClock.elapsedRealtime();
            paused = false;
            resolveValue(call, true);
        } catch (Exception e) {
            call.reject("Resume failed: " + e.getMessage(), "NOT_SUPPORTED_OS_VERSION");
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (recorder == null && pendingResult != null) {
            JSObject out = new JSObject();
            out.put("value", pendingResult);
            pendingResult = null;
            pendingMs = 0;
            call.resolve(out);
            return;
        }
        if (recorder == null || currentFile == null) {
            call.reject("No recording in progress", "RECORDING_HAS_NOT_STARTED");
            return;
        }
        JSObject value = captureAndRelease(getContext());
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
        if (recorder != null) {
            st = paused ? "PAUSED" : "RECORDING";
            ms = durationMs();
        } else if (pendingResult != null) {
            st = "INTERRUPTED";
            ms = pendingMs;
        } else {
            st = "NONE";
        }
        out.put("status", st);
        out.put("msDuration", ms);
        call.resolve(out);
    }

    private static long durationMs() {
        return accumulatedMs + (paused ? 0 : SystemClock.elapsedRealtime() - segmentStartMs);
    }

    // Stops the recorder and returns the finished file, or null when nothing usable was captured.
    private static JSObject captureAndRelease(Context ctx) {
        if (recorder == null) return null;
        long total = durationMs();
        File file = currentFile;
        boolean ok = true;
        try {
            recorder.stop();
        } catch (RuntimeException e) {
            // stop() throws when nothing was captured (very short recording)
            ok = false;
        }
        releaseRecorder();
        stopService(ctx);
        lastCapturedMs = total;
        if (!ok || file == null || !file.exists() || file.length() == 0) {
            if (file != null) file.delete();
            return null;
        }
        JSObject value = new JSObject();
        value.put("path", file.getAbsolutePath());
        value.put("msDuration", total);
        value.put("mimeType", "audio/mp4");
        return value;
    }

    private static void keepPending(JSObject value) {
        pendingResult = value;
        pendingMs = lastCapturedMs;
    }

    // Runs when MediaRecorder reports an error. Finalize what was captured and tell JS.
    private static void onRecorderFailed() {
        if (recorder == null) return;
        JSObject value = captureAndRelease(appContext);
        if (value != null) keepPending(value);
        if (active != null) active.notifyListeners(EVENT_INTERRUPTED, new JSObject());
    }

    // Called by the notification's Stop button. The recording is saved and JS collects it later.
    static void stopFromNotification(Context ctx) {
        if (recorder == null) return;
        JSObject value = captureAndRelease(ctx);
        if (value != null) keepPending(value);
        if (active != null) active.notifyListeners(EVENT_STOPPED, new JSObject());
    }

    private void resolveValue(PluginCall call, boolean value) {
        JSObject out = new JSObject();
        out.put("value", value);
        call.resolve(out);
    }

    private static void releaseRecorder() {
        if (recorder != null) {
            try { recorder.release(); } catch (Exception ignored) { }
        }
        recorder = null;
        currentFile = null;
        paused = false;
        accumulatedMs = 0;
    }

    private static void stopService(Context ctx) {
        if (ctx != null) ctx.stopService(new Intent(ctx, AudioRecorderService.class));
    }

    private static void deleteOldTemp(Context ctx) {
        File dir = new File(ctx.getCacheDir(), "rec-tmp");
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) f.delete();
    }

    @Override
    protected void handleOnDestroy() {
        // Do NOT stop the recording here: the Activity can be destroyed while the recording must go on.
        if (active == this) active = null;
        super.handleOnDestroy();
    }
}
