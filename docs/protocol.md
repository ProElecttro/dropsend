# How DropSend recovers from a broken connection

During a transfer the sender may be ahead of the receiver. The last acknowledgement might also have been lost. DropSend therefore treats the receiver's retained byte position as the point from which to resume. The sender checks that this position is consistent with what it has transmitted.

## Pairing and transport

1. The host generates an 80-bit random secret encoded as 16 Crockford Base32 characters. The QR carries that code in the URL fragment. The joining client removes the fragment from its current history entry. The host registers a domain-separated hash of the code as its PeerServer ID.
2. Each endpoint generates an ephemeral P-256 key pair for this session. After the ordered, reliable WebRTC data channel opens, both endpoints send a 65-byte public point and a fresh 32-byte challenge.
3. Both sides use the ECDH result and invitation secret as HKDF input, the host and guest handshake messages as salt, and a versioned sender role as context. Each direction gets its own AES-256-GCM key. A monotonically increasing counter supplies the nonce under each key. A protected ready message checks possession of the same keys before the engine attaches.
4. The client keeps the authenticated peer public key for this session only. A new channel must match that peer key. Fresh challenges produce new traffic keys on reconnect. A different device with the original invitation cannot inherit an established transfer.
5. The broker is still trusted for availability. The invite authenticates possession of a secret, not a real-world identity. Neither endpoint is protected against malicious client code, a compromised device, an intercepted invitation or unsafe downloaded content.

## Flow control and integrity

An encrypted offer includes file names and sizes. The receiver must approve before any payload is sent. Names are normalized, stripped of control characters and path separators, and escaped for display. ZIP entries are made unique before writing.

Each binary frame carries a one-byte type, 16-byte transfer ID, one-byte file index and four-byte big-endian offset followed by up to 32,746 bytes. The maximum plaintext transfer frame is 32,768 bytes. The transport adds a message type and authentication tag.

- The sender stops at 32 unacknowledged chunks. The transport separately waits for the WebRTC send buffer to drain when it exceeds 1 MiB.
- The receiver validates offsets, lengths and ordering. It updates SHA-256 incrementally, compacts completed chunks into Blob segments and acknowledges every eight chunks or at file boundaries.
- Each file ends with an encrypted digest. The receiver exposes files only after the full batch verifies. A mismatch discards the batch. Completion means the peer verified bytes in memory. The recipient still needs to save them.

## Worked recovery example

Suppose the sender issued chunks 1–20. The receiver retained 13, but the last acknowledgement to arrive covered chunk 8. Following a channel loss, the sender repeats the manifest. The receiver recognizes the batch and replies with its file index and offset of 425,698 bytes. The sender restores its hash state at the end of chunk 13 and reads from that offset. The first 13 chunks do not cross the wire again.

Losing a final receipt works the same way. The receiver remembers that the last batch completed and answers a repeated offer with a completion receipt. A manual pause persists until every side that paused has resumed. Reconnect state is held in memory, so closing or reloading either client ends its recovery window.

## Reproducing the checks

| Check | What it establishes |
| --- | --- |
| `DROPSEND_STRESS=1 npm test` | Protocol, Web Crypto handshake, legacy server and Android bridge checks. The stress case reassembles 268,435,456 bytes over an in-memory transport with ten interrupted sends, then validates the resulting file with Node's independent SHA-256 implementation. |
| `npm run e2e` | Two isolated Chromium clients use a local PeerServer and real WebRTC. Checks include camera denial, QR scanning from visible pixels using synthetic video, UTF-8, duplicate archive names and a forced channel drop during a 12 MiB plus 123 byte transfer. |
| `DROPSEND_URL=https://proelecttro.github.io/dropsend/ npm run e2e` | Runs against the publicly served client and shared signaling service, including a service worker reload with networking disabled. |
| `bash android/build.sh` | Builds and signs the APK, then checks Android signatures and ZIP alignment. See [Android setup](../android/README.md). |
| `bash scripts/publish.sh` | Compares the release assets with the contents of the signed APK and previews the allowed deployment files. |

### Release observations

The public browser suite passed six scenarios. The Android 16 emulator and desktop Chromium exchanged synthetic files over public signaling on the same development machine. The Android 16 virtual camera also scanned a production-format QR code and the final APK sent a file selected with the native picker. The Android share flow sent two 524,289-byte files to the browser. Both ZIP entries matched their original hashes. A 524,289-byte file sent back to the Android document picker also matched.

These checks exercise software interruption, local WebRTC and the emulator. They do not measure wide-area throughput or establish compatibility with every NAT, background suspension policy, physical camera or iOS version.

### Interview demo

Pair the Android app with a laptop. Send two files with the same name, pause midway, resume, and download the ZIP. Compare the digests. Then run the recovery test and explain why the receiver's retained position can be ahead of the sender's last acknowledgement.

![DropSend in a mobile viewport](mobile.png)
