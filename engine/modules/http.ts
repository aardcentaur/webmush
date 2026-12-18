// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from LuaSocket, Copyright Diego Nehab, and LuaSec, Copyright PUC-Rio.

// `socket.http` and `ssl.https`, which take the place of the Lua files a
// MUSHclient install carries (`socket\http.lua`, `ssl\https.lua`). A page
// cannot open a socket, so a request is made as one step by the private host
// function `web_request` (engine/script/host-table.ts), which does every
// check of policy; these modules only turn LuaSocket's and LuaSec's calling
// conventions into that one table and its answer into theirs.
//
// Each source works without Lua files: a thread's state cannot read one, so
// the URL parts and ltn12's pumping are written in here. Like LuaSocket's
// `http.lua` they require `mime`, falling back to `mime.core` where `mime.lua`
// cannot be read; otherwise they require only `socket.core` and, for
// `ssl.https`, `socket.http`.

import type { ReplacementModule } from "../script/preload.ts";

/** Members of `socket.http` that are not built. */
export const HTTP_UNBUILT: readonly string[] = ["open"];

/** Members of `ssl.https` that are not built. */
export const HTTPS_UNBUILT: readonly string[] = ["tcp"];

const HTTP_CORE = String.raw`
local name, host = ...
local socket = require "socket.core"
-- a thread cannot read mime.lua, and mime.core alone would stop it loading later
local found, mime = pcall(require, "mime")
if not found then mime = require "mime.core" end
local type, pairs, ipairs, tostring, tonumber, assert =
  type, pairs, ipairs, tostring, tonumber, assert
local sfind, sgsub, ssub, slower, sbyte, schar, sformat, slen =
  string.find, string.gsub, string.sub, string.lower, string.byte, string.char, string.format,
  string.len
local concat, insert = table.concat, table.insert

local try = socket.newtry()
local http

-- URL parts

local function unescape(s)
  return (sgsub(s, "%%(%x%x)", function (hex) return schar(tonumber(hex, 16)) end))
end

local segment_set = {}
for _, c in ipairs { "-", "_", ".", "!", "~", "*", "'", "(", ")", ":", "@", "&", "=", "+", "$", "," } do
  segment_set[c] = 1
end

local function protect_segment(s)
  return (sgsub(s, "([^A-Za-z0-9_])", function (c)
    if segment_set[c] then return c else return sformat("%%%02x", sbyte(c)) end
  end))
end

local function parse_path(path)
  local parsed = {}
  path = path or ""
  sgsub(path, "([^/]+)", function (s) insert(parsed, s) end)
  for i = 1, #parsed do parsed[i] = unescape(parsed[i]) end
  if ssub(path, 1, 1) == "/" then parsed.is_absolute = 1 end
  if ssub(path, -1, -1) == "/" then parsed.is_directory = 1 end
  return parsed
end

local function build_path(parsed)
  local path = ""
  local n = #parsed
  for i = 1, n - 1 do path = path .. protect_segment(parsed[i]) .. "/" end
  if n > 0 then
    path = path .. protect_segment(parsed[n])
    if parsed.is_directory then path = path .. "/" end
  end
  if parsed.is_absolute then path = "/" .. path end
  return path
end

local function parse(url, default)
  local parsed = {}
  for i, v in pairs(default or parsed) do parsed[i] = v end
  if not url or url == "" then return nil, "invalid url" end
  url = sgsub(url, "#(.*)$", function (f) parsed.fragment = f return "" end)
  url = sgsub(url, "^([%w][%w%+%-%.]*)%:", function (s) parsed.scheme = s return "" end)
  url = sgsub(url, "^//([^/]*)", function (n) parsed.authority = n return "" end)
  url = sgsub(url, "%?(.*)", function (q) parsed.query = q return "" end)
  url = sgsub(url, "%;(.*)", function (p) parsed.params = p return "" end)
  if url ~= "" then parsed.path = url end
  local authority = parsed.authority
  if not authority then return parsed end
  authority = sgsub(authority, "^([^@]*)@", function (u) parsed.userinfo = u return "" end)
  authority = sgsub(authority, ":([^:]*)$", function (p) parsed.port = p return "" end)
  if authority ~= "" then parsed.host = authority end
  local userinfo = parsed.userinfo
  if not userinfo then return parsed end
  userinfo = sgsub(userinfo, ":([^:]*)$", function (p) parsed.password = p return "" end)
  parsed.user = userinfo
  return parsed
end

local function build(parsed)
  local ppath = parse_path(parsed.path or "")
  local url = build_path(ppath)
  if parsed.params then url = url .. ";" .. parsed.params end
  if parsed.query then url = url .. "?" .. parsed.query end
  local authority = parsed.authority
  if parsed.host then
    authority = parsed.host
    if parsed.port then authority = authority .. ":" .. parsed.port end
    local userinfo = parsed.userinfo
    if parsed.user then
      userinfo = parsed.user
      if parsed.password then userinfo = userinfo .. ":" .. parsed.password end
    end
    if userinfo then authority = userinfo .. "@" .. authority end
  end
  if authority then url = "//" .. authority .. url end
  if parsed.scheme then url = parsed.scheme .. ":" .. url end
  if parsed.fragment then url = url .. "#" .. parsed.fragment end
  return url
end

-- ltn12's pumps

local function pumpstep(src, snk)
  local chunk, src_err = src()
  local ret, snk_err = snk(chunk, src_err)
  if chunk and ret then return 1 else return nil, src_err or snk_err end
end

local function pumpall(src, snk, step)
  assert(src and snk)
  step = step or pumpstep
  while true do
    local ret, err = step(src, snk)
    if not ret then
      if err then return nil, err else return 1 end
    end
  end
end

local function oncesource(s)
  local done = (s == "")
  return function ()
    if done then return nil end
    done = true
    return s
  end
end

local function nullsink() return 1 end

-- the request

local function adjusturi(reqt)
  return build {
    path = try(reqt.path, "invalid path 'nil'"),
    params = reqt.params,
    query = reqt.query,
    fragment = reqt.fragment,
  }
end

local function adjustheaders(reqt)
  local lower = {
    ["user-agent"] = http.USERAGENT,
    ["host"] = reqt.host,
    ["connection"] = "close, TE",
    ["te"] = "trailers",
  }
  if reqt.user and reqt.password then
    lower["authorization"] = "Basic " .. mime.b64(reqt.user .. ":" .. reqt.password)
  end
  for i, v in pairs(reqt.headers or lower) do lower[slower(i)] = v end
  for k, v in pairs(lower) do lower[k] = tostring(v) end
  return lower
end

local default = { host = "", path = "/", scheme = "http" }

local function adjustrequest(reqt)
  local nreqt = reqt.url and parse(reqt.url, default) or {}
  for i, v in pairs(reqt) do nreqt[i] = v end
  if nreqt.port == "" then nreqt.port = nil end
  try(nreqt.host and nreqt.host ~= "", "invalid host '" .. tostring(nreqt.host) .. "'")
  nreqt.uri = reqt.uri or adjusturi(nreqt)
  nreqt.headers = adjustheaders(nreqt)
  return nreqt
end

local function trequest(reqt, secure)
  if reqt.proxy or http.PROXY then try(nil, "proxy not supported") end
  if reqt.create then try(nil, "create function not permitted") end
  local nreqt = adjustrequest(reqt)
  local body
  if nreqt.source then
    local t = {}
    try(pumpall(nreqt.source, function (chunk)
      if chunk then insert(t, chunk) end
      return 1
    end, nreqt.step))
    body = concat(t)
  end
  local scheme = secure and "https" or slower(tostring(nreqt.scheme))
  if scheme ~= "https" then scheme = "http" end
  local uri = tostring(nreqt.uri)
  if ssub(uri, 1, 1) ~= "/" then uri = "/" .. uri end
  local timeout = (secure and reqt.timeout) or http.TIMEOUT
  local rbody, code, headers, status = host.web_request {
    url = scheme .. "://" .. tostring(nreqt.host) ..
      (nreqt.port and (":" .. tostring(nreqt.port)) or "") .. uri,
    method = nreqt.method or "GET",
    headers = nreqt.headers,
    body = body,
    timeout = tonumber(timeout) or 60,
    redirect = nreqt.redirect ~= false,
  }
  if rbody == nil then try(nil, code) end
  headers = headers or {}
  if nreqt.method ~= "HEAD" and code ~= 204 and code ~= 304 and not (code >= 100 and code < 200) then
    try(pumpall(oncesource(rbody), nreqt.sink or nullsink, nreqt.step))
  end
  return 1, code, headers, status
end

local function srequest(u, b)
  local t = {}
  local reqt = {
    url = u,
    sink = function (chunk)
      if chunk then insert(t, chunk) end
      return 1
    end,
  }
  if b then
    reqt.source = oncesource(b)
    reqt.headers = {
      ["content-length"] = slen(b),
      ["content-type"] = "application/x-www-form-urlencoded",
    }
    reqt.method = "POST"
  end
  local code, headers, status = socket.skip(1, trequest(reqt, false))
  return concat(t), code, headers, status
end
`;

export const SOCKET_HTTP_SOURCE =
  HTTP_CORE +
  String.raw`
local M = {
  _NAME = "socket.http",
  _PACKAGE = "socket.",
  TIMEOUT = 60,
  PORT = 80,
  USERAGENT = socket._VERSION,
}
M._M = M
http = M

M.request = socket.protect(function (reqt, body)
  if type(reqt) == "string" then return srequest(reqt, body)
  else return trequest(reqt, false) end
end)

socket.http = M
return M
`;

export const SSL_HTTPS_SOURCE =
  HTTP_CORE +
  String.raw`
http = require "socket.http"

local M = {
  _VERSION = "0.7",
  _COPYRIGHT = "LuaSec 0.7alpha - Copyright (C) 2009-2017 PUC-Rio",
  PORT = 443,
}

local function default_https_port(u)
  return build(parse(u, { port = M.PORT }))
end

local function urlstring_totable(url, body, result_table)
  url = {
    url = default_https_port(url),
    method = body and "POST" or "GET",
    sink = function (chunk)
      if chunk then insert(result_table, chunk) end
      return 1
    end,
  }
  if body then
    url.source = oncesource(body)
    url.headers = {
      ["content-length"] = #body,
      ["content-type"] = "application/x-www-form-urlencoded",
    }
  end
  return url
end

local secure = socket.protect(function (reqt) return trequest(reqt, true) end)

function M.request(url, body)
  local result_table = {}
  local stringrequest = type(url) == "string"
  if stringrequest then
    url = urlstring_totable(url, body, result_table)
  else
    url.url = default_https_port(url.url)
  end
  if http.PROXY or url.proxy then
    return nil, "proxy not supported"
  elseif url.redirect then
    return nil, "redirect not supported"
  elseif url.create then
    return nil, "create function not permitted"
  end
  url.timeout = url.timeout or http.TIMEOUT
  local res, code, headers, status = secure(url)
  if res and stringrequest then
    return concat(result_table), code, headers, status
  end
  return res, code, headers, status
end

return M
`;

export const SOCKET_HTTP_MODULE: ReplacementModule = {
  source: SOCKET_HTTP_SOURCE,
  host: true,
  unbuilt: HTTP_UNBUILT,
};

export const SSL_HTTPS_MODULE: ReplacementModule = {
  source: SSL_HTTPS_SOURCE,
  host: true,
  unbuilt: HTTPS_UNBUILT,
};
