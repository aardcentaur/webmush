// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * luasocket_standins.c -- what LuaSocket 3.1.0's module entry point
 * (luasocket.c, compiled unchanged) needs beyond the parts of LuaSocket that
 * are compiled with it (auxiliar.c, except.c, timeout.c, compat.c): the
 * platform's start and stop, and the modules that open sockets. A page cannot
 * open a socket. Those modules register the functions that LuaSocket's do,
 * and the functions fail:
 *
 *   socket.tcp, tcp4, tcp6,     nil, "network is unreachable", as on a
 *   socket.udp, udp4, udp6,     machine whose network cannot be reached, so
 *   socket.connect              that socket.http's request and socket.lua's
 *                               connect4 and connect6 return nil and that
 *                               message instead of raising
 *   socket.dns.toip,            nil, "host not found", the original's
 *   socket.dns.tohostname,      message for a name that does not resolve,
 *   socket.dns.getaddrinfo,     so that socket.lua's bind returns nil and
 *   socket.dns.getnameinfo      that message
 *   socket.dns.gethostname,     a Lua error naming the function, as every
 *   socket.select               function WebMUSH has not built raises
 *
 * It also holds the sleep under timeout.c's socket.sleep. timeout.c is
 * compiled with nanosleep named webmush_nanosleep (vm/build.sh), which asks
 * the host to sleep (Module.bridgeSleep). Without the import the module
 * waits by watching the clock, polling the stop check. Either way the stop
 * check is asked once more afterwards, so a stop seen while asleep ends the
 * run at the next Lua check.
 */
#include <time.h>
#include <sys/time.h>
#include <emscripten.h>

#include "lua.h"
#include "lauxlib.h"

#include "luasocket.h"
#include "buffer.h"
#include "inet.h"
#include "tcp.h"
#include "udp.h"
#include "select.h"

#define NOT_BUILT " is not implemented in WebMUSH yet"

/* vm.c: 1 once a stop has been seen in this outermost run, or when the page
   asks now */
int webmush_service_poll_stop(void);

int socket_open(void) { return 1; }
int socket_close(void) { return 1; }

EM_JS(int, js_sleep, (double ms), {
  return Module.bridgeSleep ? Module.bridgeSleep(ms) : 0;
});

static double now_ms(void) {
  struct timeval v;
  gettimeofday(&v, NULL);
  return v.tv_sec * 1000.0 + v.tv_usec / 1000.0;
}

/* nanosleep as timeout.c calls it. Always 0 (slept, or cut short by a
   stop), so timeout.c never reads `rem`. */
int webmush_nanosleep(const struct timespec *req, struct timespec *rem) {
  double ms = (double)req->tv_sec * 1000.0 + (double)req->tv_nsec / 1.0e6;
  (void)rem;
  if (!(ms > 0)) return 0;
  if (!js_sleep(ms)) {
    double end = now_ms() + ms;
    while (now_ms() < end)
      if (webmush_service_poll_stop()) return 0;
  }
  webmush_service_poll_stop();
  return 0;
}

/* The network modules. Each *_open is called by luaopen_socket_core with
   the module's table on top of the stack, and registers into it. */

static int unreachable(lua_State *L) {
  lua_pushnil(L);
  lua_pushliteral(L, "network is unreachable");
  return 2;
}

static int host_not_found(lua_State *L) {
  luaL_checkstring(L, 1);
  lua_pushnil(L);
  lua_pushliteral(L, "host not found");
  return 2;
}

static int dns_gethostname(lua_State *L) {
  return luaL_error(L, "socket.core.dns.gethostname" NOT_BUILT);
}

static int global_select(lua_State *L) {
  return luaL_error(L, "socket.core.select" NOT_BUILT);
}

static const luaL_Reg dns_func[] = {
  { "toip", host_not_found },
  { "tohostname", host_not_found },
  { "getaddrinfo", host_not_found },
  { "getnameinfo", host_not_found },
  { "gethostname", dns_gethostname },
  { NULL, NULL }
};
static const luaL_Reg tcp_func[] = {
  { "tcp", unreachable },
  { "tcp4", unreachable },
  { "tcp6", unreachable },
  { "connect", unreachable },
  { NULL, NULL }
};
static const luaL_Reg udp_func[] = {
  { "udp", unreachable },
  { "udp4", unreachable },
  { "udp6", unreachable },
  { NULL, NULL }
};
static const luaL_Reg select_func[] = { { "select", global_select }, { NULL, NULL } };

int buffer_open(lua_State *L) {
  (void)L;
  return 0;
}

int inet_open(lua_State *L) {
  lua_pushstring(L, "dns");
  lua_newtable(L);
  luaL_register(L, NULL, dns_func);
  lua_settable(L, -3);
  return 0;
}

int tcp_open(lua_State *L) {
  luaL_register(L, NULL, tcp_func);
  return 0;
}

int udp_open(lua_State *L) {
  luaL_register(L, NULL, udp_func);
  return 0;
}

int select_open(lua_State *L) {
  luaL_register(L, NULL, select_func);
  return 0;
}
