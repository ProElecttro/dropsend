# DropSend for Android

The APK runs the same TypeScript transfer client as the website. Its HTML, scripts, icons and fonts are bundled locally. Opening the app never downloads executable code. Pairing needs internet connectivity. Use Android 8.0 or later with a current Android System WebView.

## Build

Install Node.js, a JDK (tested with 11), Android SDK platform 35 and Build Tools 35.0.0, Python 3, OpenSSL, zip and shasum. On macOS the script looks in `~/Library/Android/sdk` by default. For another installation set `ANDROID_HOME`, or specify `ANDROID_JAR` and `BUILD_TOOLS` separately.

From the repository root run the following commands.

```sh
npm ci
node --test android/test/bridge.cjs
npm run build
bash android/build.sh
```

The build signs `android/DropSend.apk`, verifies its APK signature and ZIP alignment, and prints a SHA-256 checksum. The first build creates a local signing identity in `android/signing.p12` and a password in `android/signing.pass`. Back both up privately for future releases. Never publish either file. Rebuilding with a different identity prevents in-place updates.

Install the signed APK on a connected test device with `adb install -r android/DropSend.apk` or open the downloaded APK on Android. Keep the app in the foreground during transfers and save received files before closing the activity.

## What the Android integration does

- Choose one or more files through the system picker, or use Android Share from a gallery, file manager or text selection. Shared items are staged for review before sending. Add up to 1,000 files per batch using multiple selections if necessary. Update the other device as well. Temporary device storage and WebView memory still constrain large transfers.
- Scan a QR using the optional camera permission or enter a code manually. The app accepts `dropsend://join/<code>` and can receive a shared DropSend invite URL. HTTPS links may open in the browser depending on Android link settings.
- Choose exactly where to save a received file through the system document picker. Closing that picker cancels the save. Saved files remain in the chosen folder independently of the app.
- No blanket storage access is requested. The APK grants a message port only to its local HTTPS origin. Shared files are exposed through single-use local URLs. Saves send at most one 192 KiB data block at a time to the native writer.

The default configuration allows PeerJS signaling at `0.peerjs.com` and encrypted HTTPS relay traffic at `ppng.io`. For a custom deployment, keep the client invite URL, Android intent filter and parser, and the network allowlist in `src/LocalAssets.java` consistent.

## Device checks

1. Open DropSend, pair it with a second browser, then use Android Share to select two local files. Verify that both appear in the queue before sending.
2. Send those files, download them in the browser and compare SHA-256 values against the originals.
3. Send a binary file in the reverse direction. Cancel the first save, retry, then compare the saved file's digest with the original.
4. Deny camera access and use code entry. Then allow camera access and scan the other device's QR code.
5. Open an invite from another app while DropSend is running. Confirm it stays in the bundled app and handles the invite without loading remote web content.
