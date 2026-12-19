--[[--
Book Drop: send books from your phone to KOReader over Wi-Fi.

Tools ▸ Book Drop ▸ Start. Scan the QR code with your phone (same Wi-Fi),
pick books, done. Fonts (.ttf/.otf) go to koreader/fonts and .css files to
koreader/styletweaks, so you can customise KOReader from your phone too.
]]

local DataStorage = require("datastorage")
local Device = require("device")
local Dispatcher = require("dispatcher")
local DocumentRegistry = require("document/documentregistry")
local InfoMessage = require("ui/widget/infomessage")
local NetworkMgr = require("ui/network/manager")
local UIManager = require("ui/uimanager")
local WidgetContainer = require("ui/widget/container/widgetcontainer")
local ffiUtil = require("ffi/util")
local lfs = require("libs/libkoreader-lfs")
local logger = require("logger")
local util = require("util")
local _ = require("gettext")
local T = ffiUtil.template

local Server = require("bookdrop_server")
local PAGE = require("bookdrop_page")

local SETTINGS_KEY = "bookdrop"
local DEFAULT_PORT = 8090

-- One server for the whole app, so it keeps running when you switch
-- between the file browser and a book.
local server = nil
local server_port = nil

local function settings()
    return G_reader_settings:readSetting(SETTINGS_KEY) or {}
end
local function saveSettings(s)
    G_reader_settings:saveSetting(SETTINGS_KEY, s)
end

local function bookFolder()
    local dir = settings().folder
    if dir and lfs.attributes(dir, "mode") == "directory" then return dir end
    return G_reader_settings:readSetting("home_dir") or Device.home_dir or DataStorage:getDataDir()
end

local function ensureDir(dir)
    if lfs.attributes(dir, "mode") ~= "directory" then lfs.mkdir(dir) end
    return dir
end

local function extOf(name)
    return (name:match("%.([^.]+)$") or ""):lower()
end

local function dirFor(name)
    local ext = extOf(name)
    if ext == "ttf" or ext == "otf" then return ensureDir(DataStorage:getDataDir() .. "/fonts") end
    if ext == "css" then return ensureDir(DataStorage:getDataDir() .. "/styletweaks") end
    return nil
end

local function accept(name)
    local ext = extOf(name)
    if ext == "ttf" or ext == "otf" or ext == "css" then return true end
    return DocumentRegistry:hasProvider(name) and true or false
end

local function freeBytes(dir)
    local ok, du = pcall(util.diskUsage, dir)
    return ok and du and du.available or nil
end

local function listFiles(dir)
    local out = {}
    local ok = pcall(function()
        for f in lfs.dir(dir) do
            if f:sub(1, 1) ~= "." then
                local attr = lfs.attributes(dir .. "/" .. f)
                if attr and attr.mode == "file" and DocumentRegistry:hasProvider(f) then
                    out[#out + 1] = { name = f, size = attr.size, mtime = attr.modification }
                end
            end
        end
    end)
    if not ok then return {} end
    table.sort(out, function(a, b) return a.mtime > b.mtime end)
    return out
end

-- Find this device's address on the local network.
local function localIP()
    local ok, ip = pcall(function()
        local socket = require("socket")
        local u = socket.udp()
        u:setpeername("192.0.2.1", 9) -- no packet is sent; this only picks a route
        local addr = u:getsockname()
        u:close()
        return addr
    end)
    if ok and ip and ip ~= "0.0.0.0" and not ip:match("^127%.") then return ip end
    for _, cmd in ipairs({ "ip -4 addr show wlan0 2>/dev/null", "ifconfig wlan0 2>/dev/null", "ifconfig eth0 2>/dev/null" }) do
        local p = io.popen(cmd)
        if p then
            local out = p:read("*a") or ""
            p:close()
            local found = out:match("inet addr:(%d+%.%d+%.%d+%.%d+)") or out:match("inet (%d+%.%d+%.%d+%.%d+)")
            if found and not found:match("^127%.") then return found end
        end
    end
    return nil
end

local function firewall(port, open)
    if not Device:isKindle() then return end
    local flag = open and "-A" or "-D"
    os.execute(string.format("iptables %s INPUT -p tcp --dport %d -m conntrack --ctstate NEW,ESTABLISHED -j ACCEPT", flag, port))
    os.execute(string.format("iptables %s OUTPUT -p tcp --sport %d -m conntrack --ctstate ESTABLISHED -j ACCEPT", flag, port))
end

local function notify(text)
    local ok, Notification = pcall(require, "ui/widget/notification")
    if ok and Notification.notify then
        Notification:notify(text, Notification.SOURCE_ALWAYS_SHOW)
    else
        UIManager:show(InfoMessage:new{ text = text, timeout = 3 })
    end
end

local function refreshFileBrowser()
    local ok, FileManager = pcall(require, "apps/filemanager/filemanager")
    if ok and FileManager.instance and FileManager.instance.onRefresh then
        FileManager.instance:onRefresh()
    end
end

local BookDrop = WidgetContainer:extend{
    name = "bookdrop",
    is_doc_only = false,
}

function BookDrop:init()
    self.ui.menu:registerToMainMenu(self)
    self:onDispatcherRegisterActions()
end

function BookDrop:onDispatcherRegisterActions()
    Dispatcher:registerAction("bookdrop_toggle", {
        category = "none", event = "ToggleBookDrop",
        title = _("Book Drop: start or stop Wi-Fi upload"), general = true,
    })
end

function BookDrop:isRunning()
    return server ~= nil
end

function BookDrop:url()
    local ip = localIP()
    if not ip then return nil end
    return string.format("http://%s:%d", ip, server_port)
end

function BookDrop:start()
    if server then return self:showAddress() end
    NetworkMgr:runWhenConnected(function()
        local port = settings().port or DEFAULT_PORT
        firewall(port, true)
        local s = Server.new{
            port = port,
            page = function() return PAGE end,
            get_dir = bookFolder,
            dir_for = dirFor,
            accept = accept,
            free_bytes = freeBytes,
            list_files = listFiles,
            log = function(...) logger.warn(...) end,
            on_received = function(path, name, size)
                logger.info("BookDrop: received", path, size)
                local ext = extOf(name)
                if ext == "ttf" or ext == "otf" then
                    notify(T(_("Font received: %1\nRestart KOReader to use it."), name))
                elseif ext == "css" then
                    notify(T(_("Style tweak received: %1\nFind it in the style tweaks menu (restart if it doesn't show)."), name))
                else
                    notify(T(_("Received %1"), name))
                    refreshFileBrowser()
                end
            end,
        }
        local ok, err = s:start()
        if not ok then
            firewall(port, false)
            UIManager:show(InfoMessage:new{
                text = T(_("Book Drop couldn't start on port %1.\n\n%2"), port, tostring(err)),
            })
            return
        end
        server, server_port = s, port
        UIManager:insertZMQ(server)
        logger.info("BookDrop: listening on port", port)
        self:showAddress()
    end)
end

function BookDrop:stop(quiet)
    if not server then return end
    UIManager:removeZMQ(server)
    server:stop()
    firewall(server_port, false)
    server = nil
    logger.info("BookDrop: stopped")
    if not quiet then notify(_("Book Drop stopped")) end
end

function BookDrop:showAddress()
    local url = self:url()
    if not url then
        UIManager:show(InfoMessage:new{
            text = _("Book Drop is running, but the Kindle's network address couldn't be found. Check that Wi-Fi is connected."),
        })
        return
    end
    local ButtonDialog = require("ui/widget/buttondialog")
    local dialog
    dialog = ButtonDialog:new{
        title = T(_("Book Drop is on.\n\nOn your phone or computer (same Wi-Fi), open:\n\n%1\n\nBooks are saved to:\n%2"), url, bookFolder()),
        title_align = "center",
        buttons = {
            {
                {
                    text = _("Show QR code"),
                    callback = function()
                        UIManager:close(dialog)
                        local QRMessage = require("ui/widget/qrmessage")
                        UIManager:show(QRMessage:new{ title = _("Scan to send books"), text = url })
                    end,
                },
            },
            {
                {
                    text = _("Stop"),
                    callback = function() UIManager:close(dialog); self:stop() end,
                },
                {
                    text = _("Keep running"),
                    callback = function() UIManager:close(dialog) end,
                },
            },
        },
    }
    UIManager:show(dialog)
end

function BookDrop:onToggleBookDrop()
    if server then self:stop() else self:start() end
    return true
end

-- Wi-Fi is usually dropped while asleep, so stop cleanly.
function BookDrop:onSuspend() self:stop(true) end
function BookDrop:onEnterStandby() end
function BookDrop:onExit() self:stop(true) end
function BookDrop:onNetworkDisconnected() self:stop(true) end

function BookDrop:chooseFolder(touchmenu_instance)
    local PathChooser = require("ui/widget/pathchooser")
    UIManager:show(PathChooser:new{
        select_directory = true,
        select_file = false,
        path = bookFolder(),
        onConfirm = function(path)
            local s = settings()
            s.folder = path
            saveSettings(s)
            if touchmenu_instance then touchmenu_instance:updateItems() end
        end,
    })
end

function BookDrop:addToMainMenu(menu_items)
    menu_items.bookdrop = {
        text = _("Book Drop (send books over Wi-Fi)"),
        sorting_hint = "tools",
        sub_item_table = {
            {
                text_func = function() return server and _("Stop Book Drop") or _("Start Book Drop") end,
                keep_menu_open = true,
                callback = function(touchmenu_instance)
                    if server then self:stop() else self:start() end
                    touchmenu_instance:updateItems()
                end,
            },
            {
                text = _("Show address and QR code"),
                enabled_func = function() return server ~= nil end,
                callback = function() self:showAddress() end,
                separator = true,
            },
            {
                text_func = function() return T(_("Save books to: %1"), bookFolder()) end,
                keep_menu_open = true,
                callback = function(touchmenu_instance) self:chooseFolder(touchmenu_instance) end,
                hold_callback = function(touchmenu_instance)
                    local s = settings(); s.folder = nil; saveSettings(s)
                    touchmenu_instance:updateItems()
                    notify(_("Books will be saved to your home folder"))
                end,
                help_text = _("Hold to go back to your home folder."),
            },
            {
                text_func = function() return T(_("Port: %1"), settings().port or DEFAULT_PORT) end,
                enabled_func = function() return server == nil end,
                keep_menu_open = true,
                callback = function(touchmenu_instance)
                    local InputDialog = require("ui/widget/inputdialog")
                    local dlg
                    dlg = InputDialog:new{
                        title = _("Book Drop port"),
                        input = tostring(settings().port or DEFAULT_PORT),
                        input_type = "number",
                        buttons = { {
                            { text = _("Cancel"), id = "close", callback = function() UIManager:close(dlg) end },
                            { text = _("Save"), is_enter_default = true, callback = function()
                                local p = tonumber(dlg:getInputText())
                                if p and p >= 1024 and p <= 65535 then
                                    local s = settings(); s.port = math.floor(p); saveSettings(s)
                                end
                                UIManager:close(dlg)
                                touchmenu_instance:updateItems()
                            end },
                        } },
                    }
                    UIManager:show(dlg)
                    dlg:onShowKeyboard()
                end,
            },
        },
    }
end

return BookDrop
