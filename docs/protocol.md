# How DropSend recovers from a broken connection

During a transfer the sender may be ahead of the receiver. The last acknowledgement might also have been lost. DropSend therefore treats the receiver's retained byte position as the point from which to resume. The sender checks that this position is consistent with what it has transmitted.

## Pairing and transport

1. The host generates an 80-bit random secret encoded as 16 Crockford Base32 characters. The QR carries that code in the URL fragment. The joining client removes the fragment from its current history entry. The host registers a domain-separated hash of the code as its PeerServer ID.
2. Each endpoint generates an ephemeral P-256 key pair for this session. On a new WebRTC channel or HTTPS fallback, both endpoints send a 65-byte public point and a fresh 32-byte challenge.
3. Both sides use the ECDH result and invitation secret as HKDF input, the host and guest handshake messages as salt, and a versioned sender role as context. Each direction gets its own AES-256-GCM key. A monotonically increasing counter supplies the nonce under each key. A protected ready message checks possession of the same keys before the engine attaches.
4. The client keeps the authenticated peer public key for this session only. A new channel must match that peer key. Fresh challenges produce new traffic keys on reconnect. A different device with the original invitation cannot inherit an established transfer.
5. The broker is still trusted for availability. The invite authenticates possession of a secret, not a real-world identity. Neither endpoint is protected against malicious client code, a compromised device, an intercepted invitation or unsafe downloaded content.

## Relay fallback

If the WebRTC handshake has not completed within seven seconds, upgraded peers derive a fresh route from the invitation and signaling connection ID. Each direction pairs a sequence of POST and GET requests at [Piping Server](https://github.com/nwtgck/piping-server). The relay sees connection metadata, public handshake material and ciphertext. A successful handshake is required before a manifest or payload can be sent. Packets are capped at 2 MiB. Idle peers send keepalives, and a request stalled for 45 seconds triggers reconnect. Reconnect retries signaling, tries direct transport again and can switch routes while retaining the verified peer identity.

## Flow control and integrity

An encrypted offer spans up to ten ordered pages of 100 file names and sizes each. The UI presents the combined list in one request. The receiver must approve before any payload is sent. Names are normalized, stripped of control characters and path separators, and escaped for display. ZIP entries are made unique before writing.

Each binary frame carries a one-byte type and 16-byte transfer ID. Type 1 uses a one-byte file index and four-byte big-endian offset followed by up to 32,746 bytes. For batches above 256 files or containing a file of at least 4 GiB, type 2 uses a two-byte index and eight-byte offset, leaving 32,741 payload bytes. Sizes and totals must be safe JavaScript integers. The maximum plaintext transfer frame is 32,768 bytes. The transport adds a message type and authentication tag.

- The sender reads up to eight frames per file access to reduce Android content provider calls. It stops at roughly 1 MiB of unacknowledged payload. The transport separately waits for the WebRTC send buffer to drain when it exceeds 1 MiB.
- The receiver validates offsets, lengths and ordering. It updates SHA-256 incrementally, compacts completed chunks into Blob segments and acknowledges roughly every eight chunks or at file boundaries.
- Each file ends with an encrypted digest. The receiver exposes files only after the full batch verifies. A mismatch discards the batch. Completion means the peer verified bytes in memory. The recipient still needs to save them.

## Worked recovery example

Suppose the sender issued chunks 1–20. The receiver retained 13, but the last acknowledgement to arrive covered chunk 8. Following a channel loss, the sender repeats the manifest. The receiver recognizes the batch and replies with its file index and offset of 425,698 bytes. The sender restores its hash state at the end of chunk 13 and reads from that offset. The first 13 chunks do not cross the wire again.

Losing a final receipt works the same way. The receiver remembers that the last batch completed and answers a repeated offer with a completion receipt. A manual pause persists until every side that paused has resumed. Reconnect state is held in memory, so closing or reloading either client ends its recovery window.

## Reproducing the checks

| Check | What it establishes |
| --- | --- |
| `DROPSEND_STRESS=1 npm test` | Protocol, Web Crypto handshake, legacy server and Android bridge checks. The stress case reassembles 335,544,320 bytes over an in-memory transport with ten interrupted sends, then validates the resulting file with Node's independent SHA-256 implementation. |
| `npm run e2e` | Two isolated Chromium clients use a local PeerServer, real WebRTC and a loopback relay. The forced-relay cases verify a 1,000-file ZIP and interrupt a 128 MiB transfer before saving to a browser file handle. Checks include camera denial, QR scanning from visible pixels using synthetic video, UTF-8, duplicate archive names and a forced channel drop during a 12 MiB plus 123 byte transfer. |
| `DROPSEND_STRESS=1 DROPSEND_URL=https://proelecttro.github.io/dropsend/ npm run e2e` | Runs against the publicly served client and shared signaling service, including a 320 MiB interrupted transfer, public HTTPS fallback and offline startup. |
| `bash android/build.sh` | Builds and signs the APK, then checks Android signatures and ZIP alignment. See [Android setup](../android/README.md). |
| `bash scripts/publish.sh` | Compares the release assets with the contents of the signed APK and previews the allowed deployment files. |

### Release observations

On version 2.1 the Android 16 emulator used simulated LTE with its Wi-Fi disabled. Desktop Chromium on the same computer blocked direct ICE routes. The public HTTPS relay delivered Android shared text byte-for-byte and returned a 110-file batch that passed the app’s SHA-256 checks. On a direct connection the native Android document picker saved 270 MiB, and an independent hash of the saved file matched the original. Both clients shared one physical internet connection. This exercise does not establish real carrier performance or background transfer support.

### Interview demo

Pair the Android app with a laptop. Send two files with the same name, pause midway, resume, and download the ZIP. Compare the digests. Then run the recovery test and explain why the receiver's retained position can be ahead of the sender's last acknowledgement.

![DropSend in a mobile viewport](mobile.png)
