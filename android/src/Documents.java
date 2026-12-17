package dev.proelecttro.dropsend;

import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Process;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.ValueCallback;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class Documents {
    private static final int PICK = 42, SAVE = 43;
    private static final int MAX_FILES = 100;
    private static final long MAX_BYTES = 256L << 20;
    private static final String CANNOT_SHARE = "Choose up to 100 readable files totaling 256 MiB or less.";
    private final MainActivity activity;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Map<String, Uri> shares = new ConcurrentHashMap<>();
    private ValueCallback<Uri[]> picker;
    private boolean saving, sharing;
    private long remaining;
    private OutputStream destination;

    Documents(MainActivity activity) {
        this.activity = activity;
    }

    boolean pick(ValueCallback<Uri[]> callback, boolean multiple) {
        if (picker != null || saving) return false;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
        picker = callback;
        try {
            activity.startActivityForResult(intent, PICK);
            return true;
        } catch (RuntimeException e) {
            picker = null;
            return false;
        }
    }

    // Require content URIs with grants held by this app. Never open paths or
    // file:// URIs supplied by another app, including through the system picker.
    private boolean granted(Uri uri, int mode) {
        return uri != null && "content".equals(uri.getScheme()) && uri.getAuthority() != null &&
                activity.checkUriPermission(uri, Process.myPid(), Process.myUid(), mode)
                        == PackageManager.PERMISSION_GRANTED;
    }

    private List<Uri> uris(Intent intent) {
        List<Uri> result = new ArrayList<>();
        ClipData clip = intent.getClipData();
        if (clip != null) {
            if (clip.getItemCount() > MAX_FILES) throw new IllegalArgumentException();
            for (int i = 0; i < clip.getItemCount(); i++) result.add(clip.getItemAt(i).getUri());
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            result = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
        } else if (Intent.ACTION_SEND.equals(intent.getAction())) {
            result.add(intent.getParcelableExtra(Intent.EXTRA_STREAM));
        } else result.add(intent.getData());
        if (result == null || result.size() > MAX_FILES || result.isEmpty()) throw new IllegalArgumentException();
        for (Uri uri : result) {
            if (!granted(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)) throw new IllegalArgumentException();
        }
        return result;
    }

    void open(Intent intent) {
        String action = intent.getAction();
        try {
            String link = null;
            CharSequence text = null;
            if (Intent.ACTION_VIEW.equals(action)) link = intent.getDataString();
            if (Intent.ACTION_SEND.equals(action)) {
                text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
                if (text != null && text.length() <= 128) link = text.toString().trim();
            }
            if (link != null && link.matches(
                    "(?:https://proelecttro\\.github\\.io/dropsend/#join=|dropsend://join/)[a-zA-Z0-9-]{16,19}")) {
                activity.send(new JSONObject().put("link", link).toString());
                return;
            }
            if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;
            if (sharing) {
                toast("Finish importing files before sharing more.");
                return;
            }
            if (text != null && !intent.hasExtra(Intent.EXTRA_STREAM) &&
                    "text/plain".equals(intent.getType()) && text.length() > 0) {
                activity.send(new JSONObject().put("text", text.toString()).toString());
                return;
            }
            List<Uri> files = uris(intent);
            sharing = true;
            io.execute(() -> share(files));
        } catch (Exception error) {
            toast(CANNOT_SHARE);
        }
    }

    // Use opaque, single-use local URLs to stream files to the WebView.
    // The page never sees raw provider URIs or gets general filesystem access.
    private void share(List<Uri> files) {
        try {
            JSONArray entries = new JSONArray();
            long left = MAX_BYTES;
            for (Uri uri : files) {
                String name = "Shared file " + (entries.length() + 1);
                long size = -1;
                String[] columns = {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
                try (Cursor c = activity.getContentResolver().query(uri, columns, null, null, null)) {
                    if (c != null && c.moveToFirst()) {
                        int title = c.getColumnIndex(columns[0]);
                        int length = c.getColumnIndex(columns[1]);
                        if (title >= 0 && !c.isNull(title)) name = c.getString(title);
                        if (length >= 0 && !c.isNull(length)) size = c.getLong(length);
                    }
                }
                if (size > left) throw new IOException();
                if (size > 0) left -= size;
                String type = activity.getContentResolver().getType(uri);
                String path = "/share/" + UUID.randomUUID();
                shares.put(path, uri);
                entries.put(new JSONObject().put("name", safeName(name)).put("size", size)
                        .put("type", type == null ? "application/octet-stream" : type).put("path", path));
            }
            activity.send(new JSONObject().put("files", entries).toString());
        } catch (Exception error) {
            activity.runOnUiThread(() -> receive("unreadable"));
        }
    }

    InputStream take(String path) throws IOException {
        Uri uri = shares.remove(path);
        return uri == null ? null : activity.getContentResolver().openInputStream(uri);
    }

    private void toast(String text) {
        Toast.makeText(activity, text, Toast.LENGTH_LONG).show();
    }

    private static String safeName(String name) {
        name = name.replaceAll("[\\p{Cc}\\p{Cf}/\\\\]", "_").trim();
        if (name.equals(".") || name.equals("..") || name.isEmpty()) return "DropSend";
        return name.substring(0, Math.min(200, name.length()));
    }

    void receive(String message) {
        if ("shared".equals(message) || "unreadable".equals(message)) {
            shares.clear();
            sharing = false;
            if (message.equals("unreadable")) toast(CANNOT_SHARE);
        } else if (message != null && message.startsWith("{") && !saving && picker == null) {
            try {
                JSONObject info = new JSONObject(message);
                remaining = info.getLong("size");
                if (remaining < 0 || remaining > MAX_BYTES + (1 << 20)) throw new IOException();
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("application/octet-stream")
                        .putExtra(Intent.EXTRA_TITLE, safeName(info.getString("name")));
                saving = true;
                activity.startActivityForResult(intent, SAVE);
            } catch (Exception error) {
                complete("failed");
            }
        } else if (saving && message != null) {
            io.execute(() -> write(message));
        } else if (!"abort".equals(message)) activity.send("failed");
    }

    void result(int code, Intent intent) {
        if (code == PICK && picker != null) {
            Uri[] result = null;
            if (intent != null) {
                try {
                    result = uris(intent).toArray(new Uri[0]);
                } catch (RuntimeException error) {
                    toast(CANNOT_SHARE);
                }
            }
            picker.onReceiveValue(result);
            picker = null;
        } else if (code == SAVE && saving) {
            Uri target = intent == null ? null : intent.getData();
            if (target == null) complete("cancel");
            else if (!granted(target, Intent.FLAG_GRANT_WRITE_URI_PERMISSION)) complete("failed");
            else io.execute(() -> {
                try {
                    destination = activity.getContentResolver().openOutputStream(target, "wt");
                    if (destination == null) throw new IOException();
                    activity.send("ok");
                } catch (IOException | RuntimeException error) {
                    complete("failed");
                }
            });
        }
    }

    private void write(String message) {
        try {
            if ("abort".equals(message)) {
                close();
                complete(null);
            } else if ("finish".equals(message) && remaining == 0 && destination != null) {
                destination.close();
                destination = null;
                complete("ok");
            } else {
                if (!message.startsWith("+") || message.length() > 262145 || destination == null)
                    throw new IOException();
                byte[] bytes = Base64.decode(message.substring(1), Base64.NO_WRAP);
                if (bytes.length > remaining) throw new IOException();
                destination.write(bytes);
                remaining -= bytes.length;
                activity.send("ok");
            }
        } catch (IOException | RuntimeException error) {
            close();
            complete("failed");
        }
    }

    private void complete(String status) {
        activity.runOnUiThread(() -> {
            saving = false;
            if (status != null) activity.send(status);
        });
    }

    private void close() {
        if (destination != null) {
            try { destination.close(); } catch (IOException ignored) {}
            destination = null;
        }
    }

    void shutdown() {
        if (picker != null) picker.onReceiveValue(null);
        shares.clear();
        io.execute(this::close);
        io.shutdown();
    }
}
