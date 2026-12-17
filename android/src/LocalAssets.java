package dev.proelecttro.dropsend;

import android.net.Uri;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

final class LocalAssets extends WebViewClient {
    static final String ORIGIN = "https://appassets.androidplatform.net";
    static final String INDEX = ORIGIN + "/index.html";
    private final MainActivity activity;
    private final Documents documents;

    LocalAssets(MainActivity activity, Documents documents) {
        this.activity = activity;
        this.documents = documents;
    }

    static boolean isLocal(Uri url) {
        return "https".equals(url.getScheme()) && "appassets.androidplatform.net".equals(url.getEncodedAuthority());
    }

    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        // Invite links are parsed by the app, never navigated to.
        return true;
    }

    @Override public void onPageFinished(WebView view, String url) {
        if (INDEX.equals(url)) activity.connect();
    }

    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        if (request.isForMainFrame() && !INDEX.equals(url.toString())) return missing();
        if (!isLocal(url)) {
            if ("https".equals(url.getScheme()) && ("0.peerjs.com".equals(url.getHost()) || "ppng.io".equals(url.getHost()))) return null;
            return missing();
        }
        String path = url.getEncodedPath();
        if (path == null || !path.matches("/[a-zA-Z0-9_./-]+") || path.contains("..")) return missing();
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        try {
            if (path.startsWith("/share/")) {
                InputStream stream = documents.take(path);
                if (stream == null) return missing();
                headers.put("Content-Security-Policy", "default-src 'none'");
                headers.put("Content-Disposition", "attachment");
                return new WebResourceResponse("application/octet-stream", null, 200, "OK", headers, stream);
            }
            if (path.equals("/index.html")) {
                headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self'; "
                        + "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; "
                        + "media-src 'self' blob:; worker-src 'self' blob:; "
                        + "connect-src 'self' https://0.peerjs.com wss://0.peerjs.com https://ppng.io; "
                        + "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
            }
            String ext = path.substring(path.lastIndexOf('.') + 1);
            String type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (ext.equals("js") || ext.equals("mjs")) type = "text/javascript";
            if (ext.equals("woff2")) type = "font/woff2";
            if (ext.equals("webmanifest")) type = "application/manifest+json";
            if (type == null) type = "application/octet-stream";
            InputStream stream = activity.getAssets().open(path.substring(1));
            return new WebResourceResponse(type, type.startsWith("text/") ? "UTF-8" : null,
                    200, "OK", headers, stream);
        } catch (IOException | RuntimeException error) {
            return missing();
        }
    }

    private static WebResourceResponse missing() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not found",
                Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }
}
