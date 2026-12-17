# DropSend

[Open DropSend](https://proelecttro.github.io/dropsend/) · [Download Android APK](https://proelecttro.github.io/dropsend/DropSend.apk) · [APK checksum](https://proelecttro.github.io/dropsend/DropSend.apk.sha256) · [Protocol and test notes](docs/protocol.md)

Send files between a phone and a computer, or between two browsers. Pair once, then send in either direction. DropSend tries direct WebRTC first. If mobile data and Wi-Fi cannot connect directly, both devices switch to an encrypted HTTPS relay. A dropped connection can resume from the last block the receiver kept.

![DropSend web client showing a file drop zone and an example pairing code](docs/desktop.png)

## Try it in a minute

1. Open [DropSend](https://proelecttro.github.io/dropsend/) on a computer. Open the same page or the Android app on your phone.
2. On the phone, tap **Scan QR** and point the camera at the computer. You can also choose **Enter code** and type the 16 characters. For phone-to-phone pairing, tap **My QR** on one device.
3. On either device, choose files, paste text or drop files into the window. Select several items at once or tap **Add files** to build a batch. Tap **Send**. Review the names and sizes on the other device, then **Accept** or **Decline**.
4. Wait for **SHA-256 verified** and choose **Save file** or **Save ZIP**. Save before closing either app. The session has no server-side inbox.

The Android app bundles the web client with native share, camera and document-picker integration. The [APK](https://proelecttro.github.io/dropsend/DropSend.apk) is signed and distributed directly. On iPhone, open the website in Safari and use **Share → Add to Home Screen**. You can also use two tabs for a quick demo.

## What changed

The original DropSend posted photos to a private Express server on a PC over Tailscale. That mode is still available for unattended uploads. The new direct client works without a personal server, user accounts or cloud file storage. The receiver explicitly approves each batch.

| Capability | Direct mode | Original photo inbox |
| --- | --- | --- |
| Destination | Another open browser or Android app | Private server's `uploads/` directory |
| Payload | Up to 1,000 files per batch, no app-imposed byte cap | Up to 100 images, 100 MiB each, subject to proxy limits |
| Connection | PeerJS signaling with WebRTC or encrypted HTTPS fallback | HTTP on a trusted network or tailnet |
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
    Note over A,B: Try direct WebRTC, then HTTPS relay if necessary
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

Keep both apps open. Reconnection attempts last up to two minutes. Reloading, killing the app or losing its in-memory state requires a fresh transfer. Update both clients to 2.1 or later for large batches and fallback. The receiver holds temporary file data until you clear it or leave. Available storage, memory, browser quotas and Android picker limits still apply. On supported desktop browsers, ZIPs of 128 MiB or larger stream to a chosen destination. Other clients may need extra temporary space for a ZIP. You can save individual files instead.

[GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages) serves the static app and APK. [PeerServer Cloud](https://peerjs.com/server/getting-started) provides free shared signaling. Google STUN assists address discovery. If direct pairing stalls for seven seconds, [the relay adapter](src/relay.ts) attempts an encrypted connection through the public [Piping Server](https://github.com/nwtgck/piping-server) at `ppng.io`. The UI shows the active connection. Services can see IP addresses and the relay sees timing and packet sizes. File names and contents are encrypted on the sending device. Public services are best effort and may be unavailable or slow. Both devices need signaling access to pair or reconnect. Carrier data charges may apply.

## Development

Use Node.js 22.13+ or a newer supported release. The web client and the original server are separate entry points.

```sh
git clone --branch dropsend-direct https://github.com/ProElecttro/dropsend.git
cd dropsend
npm ci
npm run dev
```

Open the localhost URL printed by Vite. For isolated development, start `npm run signal` and `node e2e/pipe.mjs` in separate terminals, then run `VITE_SIGNAL_URL=http://127.0.0.1:9000/peerjs VITE_RELAY_URL=http://127.0.0.1:9001 npm run dev`. A custom signaling URL disables external STUN for local tests. Camera and Web Crypto require a secure context such as HTTPS or localhost.

```sh
npm run build
DROPSEND_STRESS=1 npm test
npx playwright install chromium
npm run e2e
DROPSEND_URL=https://proelecttro.github.io/dropsend/ npm run e2e
```

Local Playwright runs a production build with a temporary PeerServer and loopback relay. Set `DROPSEND_STRESS=1` for the additional 320 MiB browser transfer. Both runs test service-worker startup offline. See the [verification notes](docs/protocol.md) for test conditions and reproduction steps.

## Release

Build the web client with `npm run build`, then [build and sign the Android app](android/README.md). Keep both signing files private and backed up. Use `bash scripts/publish.sh` to verify that the APK embeds the same assets and check the release list. Run `bash scripts/publish.sh --publish` to push only the compiled client, APK and checksum to `origin/gh-pages`. GitHub Pages serves that branch from its root. A fork needs its own public URL and Android invite filters.

The [verification workflow](.github/workflows/direct.yml) builds the client, runs the tests and builds an APK with a disposable signing identity. Distribution uses the separate, locally signed build.

## Original self-hosted mode

To keep a private photo inbox on a PC or Raspberry Pi, run `docker compose up -d --build` and visit `http://localhost/dropsend/` or the host's private Tailscale address at `/dropsend/`. Files land in `./uploads/`. Stop it with `docker compose down`. For Node alone, `npm start` serves the inbox on port 5050.

The legacy HTTP upload endpoint trusts the network and client-supplied image MIME types. Keep it behind a trusted network boundary. The public app never uses this endpoint.
