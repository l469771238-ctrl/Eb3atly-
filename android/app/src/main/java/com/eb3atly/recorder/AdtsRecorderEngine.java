package com.eb3atly.recorder;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaRecorder;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Records the microphone to a raw AAC file in ADTS format.
 *
 * Unlike MediaRecorder (which writes an MP4 index only when it stops), every AAC frame
 * is written to the file as soon as it is encoded. Each frame has its own 7-byte ADTS
 * header, so if the app is killed in the middle, everything recorded up to that point
 * is still playable.
 *
 * One background thread owns AudioRecord, MediaCodec and the file. Pause stops reading
 * from the microphone; resume starts it again. Duration is counted in samples read.
 */
final class AdtsRecorderEngine {

    static final int SAMPLE_RATE = 44100;
    static final int CHANNELS = 1;
    static final int BIT_RATE = 128000;
    static final int SAMPLES_PER_FRAME = 1024; // AAC-LC
    static final String EXTENSION = ".aac";

    private static final String MIME = MediaFormat.MIMETYPE_AUDIO_AAC;
    private static final int SF_INDEX_44100 = 4;
    private static final long TIMEOUT_US = 10000;
    private static final int MAX_WAITS = 1000; // about 10 s of waiting for the encoder at the end

    interface Listener {
        // Called on the recording thread when the recording stopped by itself (mic error).
        void onInterrupted(AdtsRecorderEngine engine);
    }

    private final File file;
    private final Listener listener;
    private final FileOutputStream out;
    private final AudioRecord audio;
    private final MediaCodec codec;
    private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
    private final Thread thread;
    private final CountDownLatch done = new CountDownLatch(1);

    private volatile boolean paused = false;
    private volatile boolean stopRequested = false;
    private volatile long samples = 0;     // samples read from the microphone
    private volatile boolean resultOk = false;
    private boolean micOn = false;         // only touched by the recording thread
    private boolean eosSeen = false;       // only touched by the recording thread

    AdtsRecorderEngine(File file, Listener listener) throws IOException {
        this.file = file;
        this.listener = listener;
        int minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (minBuf <= 0) throw new IOException("microphone format not supported");
        audio = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, Math.max(minBuf * 2, 8192));
        if (audio.getState() != AudioRecord.STATE_INITIALIZED) {
            audio.release();
            throw new IOException("microphone not available");
        }
        MediaCodec c = null;
        FileOutputStream o = null;
        try {
            MediaFormat f = MediaFormat.createAudioFormat(MIME, SAMPLE_RATE, CHANNELS);
            f.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
            f.setInteger(MediaFormat.KEY_BIT_RATE, BIT_RATE);
            f.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);
            c = MediaCodec.createEncoderByType(MIME);
            c.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            c.start();
            o = new FileOutputStream(file);
        } catch (RuntimeException | IOException e) {
            if (c != null) {
                try { c.release(); } catch (RuntimeException ignored) { }
            }
            audio.release();
            throw new IOException("encoder not available: " + e.getMessage());
        }
        codec = c;
        out = o;
        thread = new Thread(this::loop, "adts-recorder");
    }

    /** Starts the microphone and the recording thread. Call once, right after the constructor. */
    void begin() throws IOException {
        try {
            audio.startRecording();
            micOn = true;
        } catch (IllegalStateException e) {
            throw new IOException("microphone busy: " + e.getMessage());
        }
        thread.start();
    }

    /** Only for a recording that was never started with begin(): frees everything and removes the file. */
    void abort() {
        release();
        file.delete();
    }

    void pause() { paused = true; }
    void resume() { paused = false; }
    boolean isPaused() { return paused; }
    void requestStop() { stopRequested = true; }
    File file() { return file; }
    boolean hasResult() { return resultOk; }
    long durationMs() { return samples * 1000L / SAMPLE_RATE; }

    boolean awaitFinish(long ms) {
        try {
            return done.await(ms, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private void loop() {
        byte[] pcm = new byte[4096];
        boolean error = false;
        try {
            while (!stopRequested) {
                if (paused) {
                    if (micOn) { audio.stop(); micOn = false; }
                    drain(false);
                    Thread.sleep(30);
                    continue;
                }
                if (!micOn) { audio.startRecording(); micOn = true; }
                int n = audio.read(pcm, 0, pcm.length);
                if (n < 0) throw new IOException("microphone read failed (" + n + ")");
                if (n > 0) {
                    feed(pcm, n);
                    samples += n / 2;
                }
                drain(false);
            }
            if (micOn) { audio.stop(); micOn = false; }
            sendEos();
            drain(true);
        } catch (Exception e) {
            error = true;
        } finally {
            release();
        }
        // Frames are written as they are encoded, so a recording that was cut short (error) still has
        // everything before the cut. Keep it; only an empty file is removed.
        resultOk = file.exists() && file.length() > 0 && samples > 0;
        boolean interrupted = error && !stopRequested;
        if (!resultOk) file.delete();
        done.countDown();
        if (interrupted) listener.onInterrupted(this);
    }

    private void feed(byte[] pcm, int n) throws IOException {
        int off = 0;
        while (off < n) {
            int idx = codec.dequeueInputBuffer(TIMEOUT_US);
            if (idx < 0) { drain(false); continue; }
            ByteBuffer in = codec.getInputBuffer(idx);
            in.clear();
            int chunk = Math.min(n - off, in.remaining());
            in.put(pcm, off, chunk);
            long pts = (samples + off / 2) * 1000000L / SAMPLE_RATE;
            codec.queueInputBuffer(idx, 0, chunk, pts, 0);
            off += chunk;
        }
    }

    private void sendEos() throws IOException {
        int waits = 0;
        while (true) {
            int idx = codec.dequeueInputBuffer(TIMEOUT_US);
            if (idx >= 0) {
                codec.queueInputBuffer(idx, 0, 0, samples * 1000000L / SAMPLE_RATE, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                return;
            }
            drain(false);
            if (++waits > MAX_WAITS) throw new IOException("encoder is stuck");
        }
    }

    // Writes out every encoded frame that is ready. When untilEos is true, waits for the last one.
    private void drain(boolean untilEos) throws IOException {
        int waits = 0;
        while (!eosSeen) {
            int idx = codec.dequeueOutputBuffer(info, untilEos ? TIMEOUT_US : 0);
            if (idx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (!untilEos) return;
                if (++waits > MAX_WAITS) throw new IOException("encoder did not finish");
                continue;
            }
            if (idx < 0) continue; // output format changed: nothing to write
            ByteBuffer buf = codec.getOutputBuffer(idx);
            if (buf != null && info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                buf.position(info.offset);
                buf.limit(info.offset + info.size);
                writeFrame(buf);
            }
            codec.releaseOutputBuffer(idx, false);
            if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                eosSeen = true;
                return;
            }
            if (!untilEos) continue;
        }
    }

    // One AAC frame with its ADTS header (profile LC, 44.1 kHz, mono).
    private void writeFrame(ByteBuffer buf) throws IOException {
        int len = buf.remaining() + 7;
        byte[] h = new byte[7];
        h[0] = (byte) 0xFF;
        h[1] = (byte) 0xF1;                                             // MPEG-4, no CRC
        h[2] = (byte) (((2 - 1) << 6) | (SF_INDEX_44100 << 2) | 0);     // profile, sample rate, channel (high bit)
        h[3] = (byte) (((CHANNELS & 3) << 6) | ((len >> 11) & 3));      // channel (low bits), frame length
        h[4] = (byte) ((len >> 3) & 0xFF);
        h[5] = (byte) (((len & 7) << 5) | 0x1F);
        h[6] = (byte) 0xFC;
        byte[] data = new byte[buf.remaining()];
        buf.get(data);
        out.write(h);
        out.write(data);
    }

    private void release() {
        try { if (micOn) audio.stop(); } catch (IllegalStateException ignored) { }
        micOn = false;
        try { audio.release(); } catch (RuntimeException ignored) { }
        try { codec.stop(); } catch (IllegalStateException ignored) { }
        try { codec.release(); } catch (RuntimeException ignored) { }
        try { out.close(); } catch (IOException ignored) { }
    }

    /** Counts the frames in an ADTS file. A last frame that was cut off is not counted. */
    static long scanDurationMs(File f) {
        long frames = 0;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
            long len = raf.length();
            long pos = 0;
            byte[] h = new byte[7];
            while (pos + 7 <= len) {
                raf.seek(pos);
                if (raf.read(h) != 7) break;
                if ((h[0] & 0xFF) != 0xFF || (h[1] & 0xF0) != 0xF0) break; // lost sync
                int flen = ((h[3] & 3) << 11) | ((h[4] & 0xFF) << 3) | ((h[5] & 0xFF) >> 5);
                if (flen < 7 || pos + flen > len) break;
                frames++;
                pos += flen;
            }
        } catch (IOException e) {
            return 0;
        }
        return frames * SAMPLES_PER_FRAME * 1000L / SAMPLE_RATE;
    }
}
