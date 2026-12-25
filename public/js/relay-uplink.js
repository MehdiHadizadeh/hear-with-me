// How the encoder's chunks reach the server.
//
//   feed — one long WebSocket, where the server has one (the Cloudflare
//          edition). A chunk costs a message instead of a request, and what
//          the server has not confirmed is sent again after a reconnect.
//   post — a request per chunk, for the Node server and for networks that let
//          no WebSocket through. A failed one is retried: a lost chunk is a
//          hole in the song for everyone listening.
//
// Chunks keep their numbers whichever way they go, so the server can put them
// in order and drop what it already had.

import { transportName } from './room-events.js';

const TOO_LATE_MS = 5000;    // older than this is not worth sending: a gap is better than a lag
const UNANSWERED_MS = 6000;  // sent, and not a word back for this long: a dead link
const RETRY_MS = 300;
const REOPEN_MS = 1000;
const FEED_GIVE_UP_MS = 2000; // no feed for this long, on a network that is up: post instead
const FEED_AGAIN_MS = 60000;
const MAX_POSTS = 8;         // about 2 s of sound under way at once
const HEADER_BYTES = 12;

const late = (chunk) => Date.now() - chunk.at > TOO_LATE_MS;

export function createRelayUplink({ api, transport = transportName() }) {
  let socket = null;
  let wanted = false;        // chunks are flowing, so a feed is worth holding open
  let failingSince = null;   // when opening a feed last started to fail
  let postUntil = transport === 'ws' ? 0 : Infinity;
  let reopenTimer = null;
  let waiting = [];          // not sent yet
  let unconfirmed = [];      // sent, not confirmed
  let heardAt = 0;           // when the server last said anything on this feed
  const posting = new Set();

  const feedOpen = () => !!socket && socket.readyState === WebSocket.OPEN;

  async function post(chunk) {
    posting.add(chunk);
    while (!late(chunk)) {
      const res = await api.uploadRelayChunk(chunk.generation, chunk.seq, chunk.bytes, TOO_LATE_MS);
      // Refused outright (not the host, not sharing): asking again changes nothing.
      if (res && res.status !== 429 && res.status < 500) break;
      await new Promise((r) => { setTimeout(r, RETRY_MS); });
    }
    posting.delete(chunk);
    flush();
  }

  function flush() {
    waiting = waiting.filter((c) => !late(c));
    if (Date.now() < postUntil) {
      while (waiting.length && posting.size < MAX_POSTS) post(waiting.shift());
      return;
    }
    if (!feedOpen()) return;
    for (const chunk of waiting.splice(0)) {
      const message = new Uint8Array(HEADER_BYTES + chunk.bytes.length);
      const head = new DataView(message.buffer);
      head.setFloat64(0, chunk.generation);
      head.setUint32(8, chunk.seq);
      message.set(chunk.bytes, HEADER_BYTES);
      socket.send(message);
      chunk.sentAt = Date.now();
      unconfirmed.push(chunk);
    }
  }

  function open() {
    clearTimeout(reopenTimer);
    reopenTimer = null;
    if (!wanted || socket || Date.now() < postUntil) return;
    const mine = new WebSocket(api.feedUrl());
    socket = mine;
    let opened = false;
    mine.addEventListener('open', () => {
      if (socket !== mine) return;
      opened = true;
      heardAt = Date.now();
      failingSince = null;
      waiting = [...unconfirmed, ...waiting];
      unconfirmed = [];
      flush();
    });
    mine.addEventListener('message', (e) => {
      if (socket === mine) heardAt = Date.now();
      let answer = null;
      try { answer = JSON.parse(e.data); } catch (err) { return; }
      if (typeof answer.ack === 'number') unconfirmed = unconfirmed.filter((c) => c.seq !== answer.ack);
    });
    mine.addEventListener('close', () => { if (socket === mine) lost(opened); });
  }

  function lost(hadOpened) {
    socket = null;
    if (!wanted) return;
    // A network that is down says nothing about whether it lets sockets through.
    if (hadOpened || navigator.onLine === false) failingSince = null;
    else if (failingSince === null) failingSince = Date.now();
    else if (Date.now() - failingSince > FEED_GIVE_UP_MS) {
      failingSince = null;
      postUntil = Date.now() + FEED_AGAIN_MS;
      unconfirmed = []; // may have arrived; twice is worse than not at all
      flush();
      return;
    }
    reopenTimer = setTimeout(open, hadOpened ? 0 : REOPEN_MS);
  }

  return {
    // `at`: when it was recorded.
    send(generation, seq, bytes, at = Date.now()) {
      wanted = true;
      waiting.push({ generation, seq, bytes, at });
      // A socket whose sends are never confirmed is dead, whatever it says. By
      // the clock of the link, not of the sound: what goes out first was
      // recorded before the link existed.
      if (feedOpen() && unconfirmed.length && Date.now() - Math.max(heardAt, unconfirmed[0].sentAt) > UNANSWERED_MS) { const dead = socket; lost(true); dead.close(); }
      if (!socket && !reopenTimer) open();
      flush();
    },

    // How old the oldest sound still on this side is: the measure of a network
    // that cannot carry what it is given.
    behindMs() {
      const oldest = Math.min(...[...waiting, ...unconfirmed, ...posting].map((c) => c.at));
      return oldest === Infinity ? 0 : Date.now() - oldest;
    },

    // The encoder stopped. The feed goes too: an open one keeps nothing alive.
    rest() {
      wanted = false;
      clearTimeout(reopenTimer);
      reopenTimer = null;
      failingSince = null;
      waiting = [];
      unconfirmed = [];
      const mine = socket;
      socket = null;
      if (mine) mine.close();
    },
  };
}
