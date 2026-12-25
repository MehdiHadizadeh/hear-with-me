# A phone that hosts: the Android app

What `app/` does when a phone is the host, why it is built this way, and what is
still unproven. How to build it: [app/README.md](../app/README.md).

## Why an app at all

No phone browser hands a page another app's sound: Chrome, Samsung Internet and
Firefox on Android have no `getDisplayMedia`. A phone browser can host a
**file**. To host **what is playing** it needs native code, and Android 10 and
later allow it: `MediaProjection` with `AudioPlaybackCapture`.

## The path

The page runs in a WebView and stays the interface. Only the sound is native:

```
AudioPlaybackCapture, 48 kHz stereo      CaptureService
   -> MediaCodec, AAC-LC, 128 kbps
   -> ADTS frames, a quarter second at a time
   -> RelayUplink                        one WebSocket to /feed, or POST /relay
   -> the room -> every guest's <audio>
```

There is no WebRTC on this side: every guest of a phone host listens on the
screen-off path, a few seconds late. The guest's page knows nothing about it.

| | |
|---|---|
| `CaptureService` | The recorder, the encoder, the foreground service and its notification. One `Session` per share. |
| `RelayUplink` | Getting chunks to the server: what is unconfirmed is sent again, what is too old is dropped. |
| `WebSocketLink` | A small WebSocket client, so the app needs no library. |
| `BitrateLadder` | 128, 96, 64, 48 kbps: down when the network cannot carry it, back up after a clean minute. Mirrors `public/shared/bitrate-ladder.js`. |
| `RoomNews` | Quiet notifications: someone arrived, the share ended. |
| `SystemAudioPlugin` | The bridge to the page (`public/js/platform.js`). |

## Why the sound used to cut in and out

Up to 0.7.1 each quarter second was its own HTTP request, two at a time. That
needs a round trip under half a second; a phone on 4G through a VPN often has
none. Chunks piled up, a lost one was never sent again, and the listener's
player threw its buffer away to catch up. From 0.8.0:

- One long connection. The next chunk does not wait for the last one's answer.
- A chunk stays on the phone until the server confirms it, for up to 5 seconds.
- A change of network (Wi-Fi to 4G) dials again at once.
- Guests start with more in hand: a whole block of Chrome's player (32 KB) and
  a second and a half on top.
- A network too thin for 128 kbps gets a thinner stream, not a broken one.

`app/test-uplink.mjs` runs these same Java classes on a desktop against six bad
networks. It needs a JDK, no phone and no SDK.

## What Android insists on

| | |
|---|---|
| Consent | Android's own dialog, every time. The token is good for one session. |
| Foreground service | Types `mediaProjection` and `microphone`, with a notification that stays. |
| Silent apps | An app can refuse to be captured. What arrives then is silence, so the service measures it and the page says so. |
| Notifications | Android 15+ hides what notifications say while the whole screen is captured. A capture of one app is spared that, and the sound is still every app's, because playback capture has no filter by the chosen app. So the host can ask for one app (`oneApp`, Android 14+, off by default), and the room's own notifications are marked public. A phone's own "hide while recording" setting is a different thing, and only the person can turn it off. |
| Volume | Capture is taken before the volume keys: the host can turn the phone down without turning the guests down. |

## Not proven yet

None of this has run on a real phone since the rewrite. Before a release, on at
least one Samsung, one Xiaomi and one Pixel:

1. **A locked screen.** Android 15 QPR1 and later end a projection when the
   screen locks. The source suggests a projection that only captures sound is
   exempt; the documentation says otherwise. The page handles both.
2. **Thirty minutes in a pocket**, on Wi-Fi and on 4G, with a guest listening.
3. **Walking out of Wi-Fi** while sharing.
4. **Notifications with "one app"**: that they show, and that the sound goes on
   when the host moves to another app or closes the chosen one.
5. **Which apps can be captured**: Telegram, YouTube, SoundCloud, Spotify, Chrome.
6. **A first install** on Android 13 or later: microphone and notifications are
   asked for together, once.
