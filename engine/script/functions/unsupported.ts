// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The chat system and UDP (methods_chat.cpp, methods_udp.cpp). A page in a
// browser can open no listening socket, no peer-to-peer chat connection and
// no UDP socket, so WebMUSH has neither feature. Each function returns what
// MUSHclient's own code returns when there is no chat connection, no
// listener and no UDP socket, read function by function from the source;
// the notes some of them would also write in the chat colour are not
// written.

import type { WorldEntry } from "../../api/world.ts";
import { done, E, num, type Registry, toLong } from "./common.ts";

const CANNOT_CREATE_CHAT_SOCKET = 30042;
const NO_CHAT_CONNECTIONS = 30044;
const CHAT_PERSON_NOT_FOUND = 30045;
const CHAT_ID_NOT_FOUND = 30048;
/** Winsock's WSAEAFNOSUPPORT: the address family is not supported. */
const WSAEAFNOSUPPORT = 10047;

const CHAT = "a browser page cannot make or accept chat connections";
const UDP = "a browser page cannot open UDP sockets";

function stub(returns: number | null | undefined, reason: string): WorldEntry {
  return { status: "stubbed", returns, reason };
}

export const UNSUPPORTED_FUNCTIONS: Registry = {
  // `ChatCallGeneral`: the socket cannot be created.
  "world.ChatCall": stub(CANNOT_CREATE_CHAT_SOCKET, CHAT),
  "world.ChatCallzChat": stub(CANNOT_CREATE_CHAT_SOCKET, CHAT),
  // `ChatAcceptCalls`: the listening socket cannot be created.
  "world.ChatAcceptCalls": stub(CANNOT_CREATE_CHAT_SOCKET, CHAT),
  // Nothing is listening, so nothing is stopped.
  "world.ChatStopAcceptingCalls": stub(undefined, CHAT),
  // A name that is not blank is taken (blank is 30046).
  "world.ChatNameChange": stub(E.OK, CHAT),
  // No connection to send to.
  "world.ChatEverybody": stub(NO_CHAT_CONNECTIONS, CHAT),
  "world.ChatGroup": stub(NO_CHAT_CONNECTIONS, CHAT),
  "world.ChatPersonal": stub(CHAT_PERSON_NOT_FOUND, CHAT),
  // No chat session has any ID.
  "world.ChatID": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatMessage": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatPing": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatPeekConnections": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatRequestConnections": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatDisconnect": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatPasteText": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatSendFile": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.ChatStopFileTransfer": stub(CHAT_ID_NOT_FOUND, CHAT),
  "world.SetChatOption": stub(CHAT_ID_NOT_FOUND, CHAT),
  // The clipboard is read first, and the engine has no clipboard to read.
  "world.ChatPasteEverybody": stub(E.ClipboardEmpty, "the engine cannot read the clipboard"),
  // No connections were closed.
  "world.ChatDisconnectAll": stub(0, CHAT),
  // No connection has that name or number.
  "world.ChatGetID": stub(0, CHAT),
  // An empty list, no session and no option are all nil.
  "world.GetChatList": stub(null, CHAT),
  "world.GetChatInfo": stub(null, CHAT),
  "world.GetChatOption": stub(null, CHAT),
  // `ChatNote` writes in the chat colour; WebMUSH has no chat to note.
  "world.ChatNote": stub(undefined, CHAT),

  // `UdpSend`: the socket cannot be created; Winsock's reason is returned.
  "world.UdpSend": stub(WSAEAFNOSUPPORT, UDP),
  // `UdpListen` from a plugin: the socket cannot be created (30046). From
  // the world's own script MUSHclient refuses first with 30035.
  "world.UdpListen": stub(E.BadParameter, UDP),
  // No ports are listened on: an empty list, nil.
  "world.UdpPortList": stub(null, UDP),
  // `GetUdpPort`: the first port of the range that no world listens on. No
  // world listens on any, so it is the first, for a valid range; MUSHclient
  // stops one short of `Last`, so a range of one port gives 0.
  "world.GetUdpPort": done((_c, a) => {
    const first = toLong(num(a[0]));
    const last = toLong(num(a[1]));
    if (first > last || first < 1 || last > 65535) return 0;
    return first < last ? first : 0;
  }),
};
