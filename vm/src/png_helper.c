// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * png_helper.c -- PNG decoding with libpng 1.6's simplified read API.
 *
 * webmush_png_decode_rgba: for the host, through the export vm_png_decode
 *   (vm.c): the miniwindow image loader decodes images synchronously inside
 *   the worker. It is also what keeps libpng linked into the module.
 * webmush_png_decode: a Lua helper, w, h, rgba = _webmush.png_decode(s)
 *   (nil, message on failure), registered in the TEST BUILD only. Production
 *   states have no _webmush table.
 */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "lua.h"
#include "lauxlib.h"
#include "png.h"

/* 0: *rgba (malloc'd, the caller frees it), *w, *h set, 8-bit RGBA row by
   row. 1: *message set (a static string or libpng's message, valid until
   the next call). */
int webmush_png_decode_rgba(const unsigned char *data, size_t len, unsigned char **rgba,
                           uint32_t *w, uint32_t *h, const char **message) {
  static char msg[64];
  png_image image;
  png_bytep buffer;
  size_t size;

  *rgba = NULL;
  memset(&image, 0, sizeof image);
  image.version = PNG_IMAGE_VERSION;
  if (!png_image_begin_read_from_memory(&image, data, len)) {
    memcpy(msg, image.message, sizeof msg);
    msg[sizeof msg - 1] = '\0';
    *message = msg;
    return 1;
  }
  image.format = PNG_FORMAT_RGBA;
  size = PNG_IMAGE_SIZE(image);
  buffer = (png_bytep)malloc(size ? size : 1);
  if (buffer == NULL) {
    png_image_free(&image);
    *message = "out of memory";
    return 1;
  }
  if (!png_image_finish_read(&image, NULL, buffer, 0, NULL)) {
    free(buffer);
    memcpy(msg, image.message, sizeof msg);
    msg[sizeof msg - 1] = '\0';
    *message = msg;
    return 1;
  }
  *rgba = buffer;
  *w = image.width;
  *h = image.height;
  return 0;
}

int webmush_png_decode(lua_State *L) {
  size_t len;
  const char *data = luaL_checklstring(L, 1, &len);
  unsigned char *rgba;
  uint32_t w, h;
  const char *message;
  if (webmush_png_decode_rgba((const unsigned char *)data, len, &rgba, &w, &h, &message) != 0) {
    if (strcmp(message, "out of memory") == 0) return luaL_error(L, "out of memory");
    lua_pushnil(L);
    lua_pushstring(L, message);
    return 2;
  }
  lua_pushinteger(L, (lua_Integer)w);
  lua_pushinteger(L, (lua_Integer)h);
  lua_pushlstring(L, (const char *)rgba, (size_t)w * h * 4);
  free(rgba);
  return 3;
}
