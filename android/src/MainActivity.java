package dev.proelecttro.dropsend;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;

import java.util.Arrays;

public final class MainActivity extends Activity {
    private static final int CAMERA = 41;
    private WebView web;
    private WebMessagePort port;
    private Documents documents;
    private PermissionRequest camera;

    @Override public void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        web = new WebView(this);
        documents = new Documents(this);
        FrameLayout frame = new FrameLayout(this);
        frame.addView(web);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            frame.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(frame);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setGeolocationEnabled(false);
        web.setWebViewClient(new LocalAssets(this, documents));
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                        FileChooserParams params) {
                return documents.pick(callback, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            }

            @Override public void onPermissionRequest(PermissionRequest request) {
                if (!LocalAssets.isLocal(request.getOrigin()) || camera != null ||
                        !Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
                    request.deny();
                } else if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[] {PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    camera = request;
                    requestPermissions(new String[] {Manifest.permission.CAMERA}, CAMERA);
                }
            }

            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                if (camera == request) camera = null;
            }
        });
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
        web.loadUrl(LocalAssets.INDEX);
    }

    // Only hand the port to the bundled document, using an exact target origin.
    // No global addJavascriptInterface object is exposed to subframes.
    void connect() {
        if (port != null) return;
        WebMessagePort[] channel = web.createWebMessageChannel();
        port = channel[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort port, WebMessage message) {
                if ("background".equals(message.getData())) moveTaskToBack(true);
                else if ("sending".equals(message.getData())) web.setKeepScreenOn(true);
                else if ("idle".equals(message.getData())) web.setKeepScreenOn(false);
                else documents.receive(message.getData());
            }
        });
        web.postWebMessage(new WebMessage("dropsend-android", new WebMessagePort[]{channel[1]}),
                Uri.parse(LocalAssets.ORIGIN));
        documents.open(getIntent());
        setIntent(new Intent());
    }

    void send(String data) {
        runOnUiThread(() -> {
            if (port != null) port.postMessage(new WebMessage(data));
        });
    }

    private void handleBack() {
        if (port != null) send("back");
        else moveTaskToBack(true);
    }

    @Override public void onBackPressed() {
        handleBack();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (port == null) setIntent(intent);
        else documents.open(intent);
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        if (code == CAMERA && camera != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
                camera.grant(new String[] {PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            } else camera.deny();
            camera = null;
        }
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        documents.result(code, result == RESULT_OK ? data : null);
    }

    @Override protected void onDestroy() {
        if (camera != null) camera.deny();
        if (port != null) port.close();
        port = null;
        documents.shutdown();
        web.destroy();
        super.onDestroy();
    }
}
