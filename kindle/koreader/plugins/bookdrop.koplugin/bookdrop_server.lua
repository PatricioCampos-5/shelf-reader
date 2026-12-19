--[[--
Book Drop: a small non-blocking HTTP server for receiving books over Wi-Fi.

It only depends on LuaSocket, so it can be tested outside KOReader.
KOReader polls it through UIManager:insertZMQ(); each call to waitEvent()
does a bounded amount of work so the reader stays responsive, and returns
nil because it never produces input events.

Routes
  GET  /                      upload page (HTML)
  GET  /api/info              {folder, free, accepted}
  GET  /api/files             [{name, size, mtime}] newest first
  POST /api/upload?name=FILE  raw request body is the file (no multipart)
]]

local socket = require("socket")

local Server = {}
Server.__index = Server

local MAX_HEADER = 16 * 1024
local MAX_SMALL_BODY = 64 * 1024
local READ_BUDGET = 1024 * 1024     -- bytes read per client per poll
local CHUNK = 64 * 1024
local IDLE_TIMEOUT = 60              -- seconds without traffic before dropping a client

local STATUS = {
    [100] = "Continue", [200] = "OK", [400] = "Bad Request", [404] = "Not Found",
    [405] = "Method Not Allowed", [409] = "Conflict", [411] = "Length Required",
    [413] = "Payload Too Large", [415] = "Unsupported Media Type",
    [431] = "Request Header Fields Too Large", [500] = "Internal Server Error",
    [507] = "Insufficient Storage",
}

-- ---------------------------------------------------------------- helpers

local function urldecode(s)
    s = s:gsub("+", " ")
    return (s:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end))
end

local function parse_query(q)
    local t = {}
    for pair in (q or ""):gmatch("[^&]+") do
        local k, v = pair:match("^([^=]*)=?(.*)$")
        if k then t[urldecode(k)] = urldecode(v) end
    end
    return t
end

local function json_str(s)
    s = tostring(s):gsub('[%c"\\]', function(c)
        if c == '"' then return '\\"' elseif c == "\\" then return "\\\\"
        elseif c == "\n" then return "\\n" elseif c == "\r" then return "\\r"
        elseif c == "\t" then return "\\t" end
        return string.format("\\u%04x", c:byte())
    end)
    return '"' .. s .. '"'
end

local ARRAY = {}
local function json(v)
    local t = type(v)
    if t == "table" then
        if #v > 0 or (next(v) == nil and getmetatable(v) == ARRAY) then
            local out = {}
            for i, x in ipairs(v) do out[i] = json(x) end
            return "[" .. table.concat(out, ",") .. "]"
        end
        local out = {}
        for k, x in pairs(v) do out[#out + 1] = json_str(k) .. ":" .. json(x) end
        return "{" .. table.concat(out, ",") .. "}"
    elseif t == "string" then return json_str(v)
    elseif t == "number" then return string.format("%.14g", v)
    elseif t == "boolean" then return tostring(v)
    end
    return "null"
end
Server.json = json
Server.ARRAY = ARRAY

--- Make an uploaded file name safe: no folders, no control characters,
--- no characters that FAT/exFAT reject, not hidden, not too long.
function Server.safe_name(name)
    if type(name) ~= "string" then return nil end
    name = name:gsub("^.*[/\\]", "")             -- basename only
    name = name:gsub("%c", ""):gsub('[:*?"<>|]', "_")
    name = name:gsub("^[%s%.]+", ""):gsub("[%s%.]+$", "")
    if #name > 200 then
        local base, ext = name:match("^(.*)(%.[^.]+)$")
        if base and #ext <= 10 then name = base:sub(1, 200 - #ext) .. ext else name = name:sub(1, 200) end
        -- don't leave a broken UTF-8 sequence at the cut
        local lead = name:match("()[\192-\255][\128-\191]*$")
        if lead then
            local b = name:byte(lead)
            local need = b >= 240 and 4 or b >= 224 and 3 or 2
            if #name - lead + 1 < need then name = name:sub(1, lead - 1) end
        end
    end
    if name == "" then return nil end
    return name
end

local function exists(path)
    local f = io.open(path, "rb")
    if f then f:close() return true end
    return false
end

--- "Book.epub" -> "Book (2).epub" if needed.
local function unique_path(dir, name)
    local path = dir .. "/" .. name
    if not exists(path) then return path, name end
    local base, ext = name:match("^(.*)(%.[^.]+)$")
    if not base then base, ext = name, "" end
    for i = 2, 999 do
        local n = string.format("%s (%d)%s", base, i, ext)
        if not exists(dir .. "/" .. n) then return dir .. "/" .. n, n end
    end
    return nil
end

-- ---------------------------------------------------------------- server

--[[--
opts:
  port         number
  page         function() -> html string
  get_dir      function() -> folder books are saved into
  dir_for      optional function(name) -> folder for this file (fonts, style tweaks)
  accept       function(name) -> true if this file type should be accepted
  free_bytes   function(dir) -> bytes free, or nil if unknown
  list_files   function(dir) -> array of {name, size, mtime}
  on_received  function(path, name, size)   called after a file is saved
  log          optional function(...)
]]
function Server.new(opts)
    local o = setmetatable({}, Server)
    o.opts = opts
    o.port = opts.port or 8080
    o.clients = {}
    o.log = opts.log or function() end
    return o
end

function Server:start()
    local srv, err = socket.bind("*", self.port)
    if not srv then return false, err or "bind failed" end
    srv:settimeout(0)
    self.srv = srv
    return true
end

function Server:isRunning()
    return self.srv ~= nil
end

function Server:stop()
    for c in pairs(self.clients) do self:drop(c) end
    if self.srv then self.srv:close() end
    self.srv = nil
end

function Server:drop(c)
    if c.file then c.file:close(); c.file = nil end
    if c.tmp then os.remove(c.tmp); c.tmp = nil end
    if c.sock then c.sock:close() end
    self.clients[c] = nil
end

function Server:respond(c, code, ctype, body)
    body = body or ""
    c.out = table.concat({
        "HTTP/1.1 ", code, " ", STATUS[code] or "OK", "\r\n",
        "Content-Type: ", ctype or "text/plain; charset=utf-8", "\r\n",
        "Content-Length: ", #body, "\r\n",
        "Cache-Control: no-store\r\n",
        "Connection: close\r\n\r\n",
        body,
    })
    c.outpos = 0
    c.state = "send"
    -- The request body may not have been read; don't wait for it.
    if c.file then c.file:close(); c.file = nil end
    if c.tmp then os.remove(c.tmp); c.tmp = nil end
end

function Server:respondJSON(c, code, v)
    self:respond(c, code, "application/json; charset=utf-8", json(v))
end

-- Called repeatedly by KOReader's main loop. Never blocks.
function Server:waitEvent()
    if not self.srv then return nil end
    for _ = 1, 8 do
        local s = self.srv:accept()
        if not s then break end
        s:settimeout(0)
        local c = { sock = s, buf = {}, buflen = 0, state = "head", last = socket.gettime() }
        self.clients[c] = true
    end
    local now = socket.gettime()
    for c in pairs(self.clients) do
        local ok, err = pcall(self.step, self, c, now)
        if not ok then
            self.log("BookDrop: error", err)
            if c.state ~= "send" then self:respondJSON(c, 500, { error = "Internal error" }) else self:drop(c) end
        end
    end
    return nil
end

function Server:hasClients()
    return next(self.clients) ~= nil
end

function Server:step(c, now)
    if c.state == "send" then
        local i, err, partial = c.sock:send(c.out, c.outpos + 1)
        local sent = i or partial or c.outpos
        if sent > c.outpos then c.outpos = sent; c.last = now end
        if c.outpos >= #c.out or (err and err ~= "timeout") then self:drop(c) end
    else
        local budget = READ_BUDGET
        while budget > 0 and c.state ~= "send" and self.clients[c] do
            local want = CHUNK
            if c.state ~= "head" then want = math.min(CHUNK, c.remaining) end
            if want <= 0 then break end
            local data, err, partial = c.sock:receive(want)
            local chunk = data or partial
            if chunk and #chunk > 0 then
                c.last = now
                budget = budget - #chunk
                self:feed(c, chunk)
            end
            if err == "closed" then
                if self.clients[c] and c.state ~= "send" then self:drop(c) end
                return
            end
            if not data then break end -- timeout: no more data right now
        end
    end
    if self.clients[c] and now - c.last > IDLE_TIMEOUT then self:drop(c) end
end

function Server:feed(c, chunk)
    if c.state == "head" then
        c.buf[#c.buf + 1] = chunk
        c.buflen = c.buflen + #chunk
        local all = table.concat(c.buf)
        local e = all:find("\r\n\r\n", 1, true)
        if not e then
            if c.buflen > MAX_HEADER then self:respond(c, 431, nil, "Headers too large") end
            c.buf = { all }
            return
        end
        c.buf = nil
        self:parseHead(c, all:sub(1, e - 1))
        if c.state == "send" then return end
        local rest = all:sub(e + 4)
        if c.state == "head" then return end
        if #rest > 0 then self:feed(c, rest) elseif c.remaining == 0 then self:finish(c) end
    elseif c.state == "upload" then
        if #chunk > c.remaining then chunk = chunk:sub(1, c.remaining) end
        local ok, err = c.file:write(chunk)
        if not ok then
            self.log("BookDrop: write failed", err)
            return self:respondJSON(c, 507, { error = "Couldn't save the file. Is the Kindle full?" })
        end
        c.remaining = c.remaining - #chunk
        if c.remaining <= 0 then self:finish(c) end
    elseif c.state == "body" then
        if #chunk > c.remaining then chunk = chunk:sub(1, c.remaining) end
        c.body[#c.body + 1] = chunk
        c.remaining = c.remaining - #chunk
        if c.remaining <= 0 then self:finish(c) end
    end
end

function Server:parseHead(c, head)
    local lines = {}
    for line in (head .. "\r\n"):gmatch("(.-)\r\n") do lines[#lines + 1] = line end
    local method, target = (lines[1] or ""):match("^(%u+)%s+(%S+)%s+HTTP/%d")
    if not method then return self:respond(c, 400, nil, "Bad request") end
    local headers = {}
    for i = 2, #lines do
        local k, v = lines[i]:match("^([^:]+):%s*(.-)%s*$")
        if k then headers[k:lower()] = v end
    end
    local path, q = target:match("^([^?]*)%??(.*)$")
    c.req = { method = method, path = path, query = parse_query(q), headers = headers }
    local len = tonumber(headers["content-length"] or "0") or 0
    c.remaining = len

    if headers["transfer-encoding"] and headers["transfer-encoding"]:lower() ~= "identity" then
        return self:respond(c, 411, nil, "Chunked uploads aren't supported")
    end

    if method == "POST" and path == "/api/upload" then
        return self:beginUpload(c, len)
    end
    if len > MAX_SMALL_BODY then return self:respond(c, 413, nil, "Too large") end
    c.body = {}
    c.state = "body"
end

function Server:beginUpload(c, len)
    local o = self.opts
    if not c.req.headers["content-length"] then
        return self:respondJSON(c, 411, { error = "Missing Content-Length" })
    end
    local name = Server.safe_name(c.req.query.name)
    if not name then return self:respondJSON(c, 400, { error = "Missing file name" }) end
    if not o.accept(name) then
        return self:respondJSON(c, 415, { error = "KOReader can't open this kind of file", name = name })
    end
    local dir = (o.dir_for and o.dir_for(name)) or o.get_dir()
    local free = o.free_bytes and o.free_bytes(dir)
    if free and len > free - 5 * 1024 * 1024 then
        return self:respondJSON(c, 507, { error = "Not enough space on the Kindle", name = name })
    end
    c.name = name
    c.dir = dir
    c.tmp = string.format("%s/.bookdrop-%d-%d.part", dir, os.time(), math.random(1e6))
    local f, err = io.open(c.tmp, "wb")
    if not f then
        c.tmp = nil
        return self:respondJSON(c, 500, { error = "Can't write to " .. dir .. " (" .. tostring(err) .. ")" })
    end
    c.file = f
    c.state = "upload"
    if (c.req.headers["expect"] or ""):lower() == "100-continue" then
        c.sock:settimeout(1)
        c.sock:send("HTTP/1.1 100 Continue\r\n\r\n")
        c.sock:settimeout(0)
    end
    if len == 0 then self:finish(c) end
end

function Server:finish(c)
    local o, req = self.opts, c.req
    if c.state == "upload" then
        c.file:close(); c.file = nil
        local final, name = unique_path(c.dir, c.name)
        if not final then return self:respondJSON(c, 409, { error = "Too many files with that name" }) end
        local ok, err = os.rename(c.tmp, final)
        if not ok then return self:respondJSON(c, 500, { error = "Couldn't save: " .. tostring(err) }) end
        c.tmp = nil
        local size = tonumber(req.headers["content-length"]) or 0
        self:respondJSON(c, 200, { ok = true, name = name, size = size })
        if o.on_received then pcall(o.on_received, final, name, size) end
        return
    end
    -- small requests
    if req.method ~= "GET" and req.method ~= "HEAD" then
        return self:respond(c, 405, nil, "Method not allowed")
    end
    if req.path == "/" or req.path == "/index.html" then
        return self:respond(c, 200, "text/html; charset=utf-8", o.page())
    elseif req.path == "/api/info" then
        local dir = o.get_dir()
        return self:respondJSON(c, 200, { folder = dir, free = o.free_bytes and o.free_bytes(dir) or false })
    elseif req.path == "/api/files" then
        local list = o.list_files and o.list_files(o.get_dir()) or {}
        setmetatable(list, ARRAY)
        return self:respondJSON(c, 200, list)
    end
    return self:respond(c, 404, nil, "Not found")
end

return Server
