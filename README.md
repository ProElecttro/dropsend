# DropSend

[Open DropSend](https://proelecttro.github.io/dropsend/) · [Download Android APK](https://proelecttro.github.io/dropsend/DropSend.apk) · [APK checksum](https://proelecttro.github.io/dropsend/DropSend.apk.sha256) · [Protocol and test notes](docs/protocol.md)

Send files between a phone and a computer, or between two browsers. Pair once, then send in either direction. Files travel directly over WebRTC. A dropped connection can resume from the last block the receiver kept.

![DropSend web client showing a file drop zone and an example pairing code](docs/desktop.png)

## Try it in a minute

1. Open [DropSend](https://proelecttro.github.io/dropsend/) on a computer. Open the same page or the Android app on your phone.
2. On the phone, tap **Scan QR** and point the camera at the computer. You can also choose **Enter code** and type the 16 characters. For phone-to-phone pairing, tap **My QR** on one device.
3. On either device, choose files, paste text or drop files into the window. Tap **Send**. Review the names and sizes on the other device, then **Accept** or **Decline**.
4. Wait for **SHA-256 verified** and choose **Save file** or **Save ZIP**. Save before closing either app. The session has no server-side inbox.

The Android app bundles the web client with native share, camera and document-picker integration. The [APK](https://proelecttro.github.io/dropsend/DropSend.apk) is signed and distributed directly. On iPhone, open the website in Safari and use **Share → Add to Home Screen**. You can also use two tabs for a quick demo.

## What changed

The original DropSend posted photos to a private Express server on a PC over Tailscale. That mode is still available for unattended uploads. The new direct client works without a personal server, user accounts or cloud file storage. The receiver explicitly approves each batch.

| Capability | Direct mode | Original photo inbox |
| --- | --- | --- |
| Destination | Another open browser or Android app | Private server's `uploads/` directory |
| Payload | Files and text, up to 100 files and 256 MiB total per batch | Up to 100 images, 100 MiB each, subject to proxy limits |
| Connection | PeerJS signaling and direct WebRTC | HTTP on a trusted network or tailnet |
| Recovery | Checkpointed reconnect, manual pause and resume | Retry the upload |
| Storage | In-session until saved or cleared | Persistent server files |

## Design

```mermaid
sequenceDiagram
    participant A as Phone
    participant S as PeerServer
    participant B as Computer
    B->>S: Register a hash-derived ID
    B-->>A: Show invitation via QR or code
    A->>S: Request direct connection
    S-->>B: Exchange WebRTC connection details
    A->>B: Exchange ephemeral keys and prove invitation
    A->>B: Encrypted manifest with names and sizes
    B->>A: Accept and confirm offset
    loop Bounded send window
        A->>B: Encrypted binary frames
        B->>A: Acknowledge received bytes
    end
    A->>B: File digests
    B->>A: Verified batch receipt
```

- [Device link](src/link.ts) uses Web Crypto, fresh P-256 keys, HKDF-SHA-256 and directional AES-GCM keys. A reconnect requires the original peer key.
- [Transfer engine](src/transfer.ts) sends ordered frames of up to 32 KiB with roughly 1 MiB outstanding. It tracks hash checkpoints, receiver offsets and pause state independently in each direction.
- [Android](android/README.md) uses a local HTTPS origin and a scoped message channel to save data in bounded blocks. Users choose files and destinations using Android's document picker.
- [Offline shell](scripts/offline.mjs) precaches only compiled app assets. Pairing still requires internet access.

### Limits and trust

Treat the invite as a secret. Anyone who has it can pair first during its ten-minute lifetime. Sharing the link through a messaging app also shares the secret with that app. The cryptographic protocol has automated tests but has not been independently audited. Integrity checks cannot tell you whether a file is safe to open.

Keep both apps open. Reconnection attempts last up to two minutes. Reloading, killing the app or losing its in-memory state requires a fresh transfer. Each received batch stays in memory until you clear it or leave. Large transfers can be constrained by device memory.

[GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages) serves the static app and APK. [PeerServer Cloud](https://peerjs.com/server/getting-started) provides free shared signaling. Google STUN assists address discovery. These services can see network metadata, including IP addresses. No TURN relay is configured. Some corporate, mobile and carrier-grade NAT networks will block direct connections. Try the same Wi-Fi if pairing fails.

## Development

Use Node.js 22.13+ or a newer supported release. The web client and the original server are separate entry points.

```sh
git clone --branch dropsend-direct https://github.com/ProElecttro/dropsend.git
cd dropsend
npm ci
npm run dev
```

Open the localhost URL printed by Vite. For an isolated setup, run `npm run signal` in one terminal and `VITE_SIGNAL_URL=http://127.0.0.1:9000/peerjs npm run dev` in another. A custom signaling URL disables external STUN for local tests. Camera and Web Crypto require a secure context such as HTTPS or localhost.

```sh
npm run build
DROPSEND_STRESS=1 npm test
npx playwright install chromium
npm run e2e
DROPSEND_URL=https://proelecttro.github.io/dropsend/ npm run e2e
```

Local Playwright serves an isolated production build and a temporary PeerServer. Both runs test service-worker startup offline. See the [verification notes](docs/protocol.md) for test conditions and reproduction steps.

## Release

Build the web client with `npm run build`, then [build and sign the Android app](android/README.md). Keep both signing files private and backed up. Use `bash scripts/publish.sh` to verify that the APK embeds the same assets and check the release list. Run `bash scripts/publish.sh --publish` to push only the compiled client, APK and checksum to `origin/gh-pages`. GitHub Pages serves that branch from its root. A fork needs its own public URL and Android invite filters.

The [verification workflow](.github/workflows/direct.yml) builds the client, runs the tests and builds an APK with a disposable signing identity. Distribution uses the separate, locally signed build.

## Original self-hosted mode

To keep a private photo inbox on a PC or Raspberry Pi, run `docker compose up -d --build` and visit `http://localhost/dropsend/` or the host's private Tailscale address at `/dropsend/`. Files land in `./uploads/`. Stop it with `docker compose down`. For Node alone, `npm start` serves the inbox on port 5050.

The legacy HTTP upload endpoint trusts the network and client-supplied image MIME types. Keep it behind a trusted network boundary. The public app never uses this endpoint.
