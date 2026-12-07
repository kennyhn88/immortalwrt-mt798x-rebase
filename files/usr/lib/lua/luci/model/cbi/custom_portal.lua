local sys  = require "luci.sys"
local uci  = require "luci.model.uci"
local i18n = require "luci.i18n"
local fs   = require "luci.fs"
local translate = i18n.translate

local CFG_DIR    = "/www/portal"
local TITLE_FILE = CFG_DIR .. "/title.txt"
local BODY_FILE  = CFG_DIR .. "/body.html"
local IMAGE_FILE = CFG_DIR .. "/image.txt"   -- 顶部横幅（单张）
local IMG_LIST   = CFG_DIR .. "/images.txt"  -- 底部轮播（多张，每行一个）

-- 本次表单提交中新上传的轮播图（_up_carousel.write 记录，_images_order.write 消费；
-- parse 按定义顺序执行，_up_carousel 在前，故此处能拿到本次上传）
local new_uploads = {}

-- 门户服务器地址（用于管理页缩略图预览；从 guest 接口 IP 推导，默认 192.168.88.1）
local guest_ip = (uci.cursor():get("network", "guest", "ipaddr")) or "192.168.88.1"
local ROOT_URL  = "http://" .. guest_ip .. ":8000"

local DEFAULT_TITLE = "欢迎使用访客网络"
local DEFAULT_BODY  = [[      <p class="sub">Guest Wi-Fi · 请先阅读以下须知</p>
      <div class="card">
        <ul>
          <li>本网络为开放式访客网络，请勿传输账号、密码等敏感信息。</li>
          <li>请遵守国家法律法规与网络安全相关规定，合法使用网络。</li>
          <li>使用后网络将自动断开，需重新确认方可再次上网。</li>
          <li>如有问题，请联系网络管理员。</li>
        </ul>
      </div>]]

local function read_file(p)
    local f = io.open(p, "r")
    if not f then return nil end
    local s = f:read("*a")
    f:close()
    return s
end

local function write_file(p, s)
    local f = io.open(p, "w")
    if not f then return end
    f:write(s or "")
    f:close()
end

-- 文件型写入时在 UCI 里同步更新 rev（仅暂存不提交），
-- 让「保存并应用」的弹窗能看到真实的待应用变更（否则提示"没有待应用的更改"造成误解）
local rev_touched = false
local function bump_rev()
    rev_touched = true
    sys.call(string.format("uci -q set guestportal.portal.rev=%d 2>/dev/null", os.time()))
end

-- 读取文本文件的每一行（去空白、去空行），返回数组
local function read_lines(p)
    local f = io.open(p, "r")
    if not f then return {} end
    local out = {}
    for line in f:lines() do
        line = line:match("^%s*(.-)%s*$")
        if line ~= "" then out[#out + 1] = line end
    end
    f:close()
    return out
end

-- 仅允许图片扩展名，文件名做净化，避免路径穿越 / 特殊字符
local ALLOWED_EXT = { png = 1, jpg = 1, jpeg = 1, gif = 1, webp = 1, svg = 1 }
local function sanitize_name(name)
    name = name:gsub("[^%w%.%-_]", "_")
    local base, ext = name:match("^(.+)%.([%w]+)$")
    if not ext or not ALLOWED_EXT[ext:lower()] then
        base = name
        ext = "png"
    end
    return os.time() .. "_" .. (base or "img") .. "." .. ext:lower()
end

local function move_upload(tmp)
    if not tmp or not fs.access(tmp) then return nil end
    fs.mkdir(CFG_DIR)
    local base = tmp:match("([^/\\]+)$") or "image.png"
    -- 文件已在 /www/portal 下（从服务器目录选文件时）：直接复用，
    -- 绝不能自我拷贝（wb 打开会先清空原文件）更不能 os.remove 删掉原文件
    if tmp == CFG_DIR .. "/" .. base then
        return "/" .. base
    end
    local dest = CFG_DIR .. "/" .. sanitize_name(base)
    local inp = io.open(tmp, "rb")
    if not inp then return nil end
    local out = io.open(dest, "wb")
    if not out then inp:close(); return nil end
    out:write(inp:read("*a"))
    inp:close(); out:close()
    os.remove(tmp)
    sys.call("chmod 644 " .. dest)
    return "/" .. dest:match("([^/]+)$")
end

m = Map("guestportal",
    translate("自定义门户认证"),
    translate([[在访客网络（Guest / Guest_5G）上启用强制门户。页面分三段：顶部横幅图片、中部说明文字、底部轮播图片，均可在本页可视化编辑。停用后访客直接上网，但仍无法访问主网络 192.168.168.0/24。]]))

s = m:section(NamedSection, "portal", "portal", translate("设置"))

-- ---------- 开关 ----------
o = s:option(ListValue, "enabled", translate("访客认证门户"),
    translate("启用后，连上访客 WiFi 的用户需先阅读说明并点击确认才能上网；停用后访客直接上网（隔离主网络的规则仍然生效）。"))
o:value("1", translate("启用"))
o:value("0", translate("停用"))
o.rmempty = false
o.default = "0"

-- ---------- 有效期 ----------
o = s:option(Value, "expire", translate("授权有效期（小时）"),
    translate("访客点击确认后允许上网的时长（小时）。到期后需重新确认。范围 1 ~ 8760（即一年）。"))
o.default = "24"
o.datatype = "uinteger"
o.rmempty = false

o = s:option(Value, "redirect", translate("认证后跳转"),
    translate("访客点击确认、认证成功后，浏览器自动跳转到的网址。"))
o.default = "http://www.google.com.hk/"
o.rmempty = true

-- ---------- 页面标题 ----------
o = s:option(Value, "_title", translate("页面标题"),
    translate("认证页顶部大标题，例如“欢迎使用访客网络”。"))
o.default = DEFAULT_TITLE
o.rmempty = false
o.cfgvalue = function(self, section)
    return read_file(TITLE_FILE) or DEFAULT_TITLE
end
o.write = function(self, section, value)
    write_file(TITLE_FILE, (value and value ~= "") and value or DEFAULT_TITLE)
    bump_rev()
end

-- ---------- 须知正文 ----------
o = s:option(TextValue, "_body", translate("须知正文（支持 HTML）"),
    translate("编辑弹窗中显示的说明文字。可直接写纯文字，也可使用 HTML 标签（如 &lt;b&gt;、&lt;li&gt;、&lt;p&gt;、&lt;a&gt;）排版。"))
o.rows = 12
o.rmempty = false
o.cfgvalue = function(self, section)
    return read_file(BODY_FILE) or DEFAULT_BODY
end
o.write = function(self, section, value)
    write_file(BODY_FILE, (value and value ~= "") and value or DEFAULT_BODY)
    bump_rev()
end

-- ---------- 顶部横幅（单张） ----------
local banner_uploaded = nil

-- 横幅图片：Value + 自定义模板（文本框为真实提交字段 + 缩略图实时预览，选中文件即显）
-- 自定义 parse：输入框清空（空串）也要照常写入，否则默认 parse 走 remove()，image.txt 不会被清空
o = s:option(Value, "_image", translate("横幅图片（可选）"),
    translate("页面顶部横幅图片，右侧显示缩略图预览（选择文件后立即显示）。可填写外部图片 URL（https://...）或本地路径；也可在下方直接上传，上传后自动填充。清空并保存即不显示横幅。"))
o.template = "custom_portal_banner"
o.rmempty = true
o.cfgvalue = function(self, section) return read_file(IMAGE_FILE) or "" end
o.parse = function(self, section)
    local fvalue = self:formvalue(section)
    if fvalue ~= nil and fvalue ~= self:cfgvalue(section) then
        self:write(section, fvalue)
    end
end
o.write = function(self, section, value)
    if not banner_uploaded then
        write_file(IMAGE_FILE, (value and value ~= "") and value or "")
        bump_rev()
    end
end

o = s:option(FileUpload, "_up_banner", translate("上传横幅图片"),
    translate("上传一张本地图片作为顶部横幅，保存到 /www/portal（默认文件夹即此处）。选择文件后上方立即显示预览，保存后正式生效。"))
o.unsafeupload = true
o.rmempty = true
o.root_directory = CFG_DIR
o.cfgvalue = function(self, section) return nil end
o.write = function(self, section, value)
    local moved = move_upload(value)
    if moved then
        write_file(IMAGE_FILE, moved)
        banner_uploaded = true
        bump_rev()
    end
end

-- ---------- 显示的轮播图（可视化管理：缩略图 / 删除 / 拖拽排序） ----------

-- 隐藏字段：承接排序/删除后的图片顺序，提交时写入 images.txt（与上传合并，避免丢失新上传）
-- 注意：必须用 Value（DummyValue.parse 是空实现，永远不会提交/写入！），
--       并用自定义模板渲染带 name 的隐藏 input（dvalue.htm 只有 id 没有 name）
o = s:option(Value, "_images_order")
o.template = "custom_portal_hidden"
o.title = translate("")
o.description = translate("")
o.cfgvalue = function(self, section)
    return table.concat(read_lines(IMG_LIST), "\n")
end
-- 自定义 parse：字段缺失（nil，如浏览器开着旧版页面）一律不动，防止误清空；
-- 空字符串 = 用户在页面上删光了轮播图，照常写入（认证页轮播区留空）
o.parse = function(self, section)
    local fvalue = self:formvalue(section)
    if fvalue ~= nil and fvalue ~= self:cfgvalue(section) then
        self:write(section, fvalue)
    end
end
o.write = function(self, section, value)
    -- 直接按提交的顺序写入（删除/排序/清空/保留均以页面列表为准）
    local final = {}
    if value then
        for line in value:gmatch("[^\r\n]+") do
            line = line:match("^%s*(.-)%s*$")
            if line ~= "" then final[#final + 1] = line end
        end
    end
    -- 同一表单中新上传的图（页面列表还没来得及包含它）追加到末尾，防止丢失
    for _, v in ipairs(new_uploads) do
        local dup = false
        for _, s in ipairs(final) do if s == v then dup = true break end end
        if not dup then final[#final + 1] = v end
    end
    write_file(IMG_LIST, table.concat(final, "\n") .. (#final > 0 and "\n" or ""))
    bump_rev()
end

-- 可视化管理器：用 DummyValue + 自定义模板渲染缩略图卡片（DummyValue 是 AbstractValue 子类，可承载任意 HTML）
o = s:option(DummyValue, "_carousel_view")
o.template  = "custom_portal_carousel"
o.rawhtml   = true
o.title     = translate("显示的轮播图")
o.description = translate("当前已选中的轮播图片。可拖动排序、点击图片右上角 × 取消显示（不会删除文件）。修改后点击“保存并应用”生效。")
-- getlist：模板渲染时才读磁盘（保存后的响应页能看到刚提交的新列表，无需手动刷新）
o.getlist   = function(self) return read_lines(IMG_LIST) end
o.rooturl   = ROOT_URL
o.cfgvalue  = function(self, section) return "" end
o.rmempty   = true

-- ---------- 上传轮播图片（可多张） ----------
o = s:option(FileUpload, "_up_carousel", translate("上传轮播图片（可多张）"),
    translate("上传一张或多张本地图片，作为页面底部轮播。可多次上传累加；默认文件夹为 /www/portal。"))
o.unsafeupload = true
o.rmempty = true
o.root_directory = CFG_DIR
o.cfgvalue = function(self, section) return nil end
o.write = function(self, section, value)
    local moved = move_upload(value)
    if moved then
        local existing = read_file(IMG_LIST) or ""
        if not existing:find(moved, 1, true) then
            write_file(IMG_LIST, (existing ~= "" and existing .. "\n" or "") .. moved .. "\n")
        end
        -- 记录本次上传，供 _images_order.write 在同一表单内保留新图
        new_uploads[#new_uploads + 1] = moved
        bump_rev()
    end
end

o = s:option(ListValue, "carousel", translate("轮播图片"),
    translate("开启后，若底部有多张图片则自动一张张轮播；关闭则只显示第一张。"))
o:value("1", translate("启用"))
o:value("0", translate("停用"))
o.default = "1"
o.rmempty = false

o = s:option(Value, "carousel_interval", translate("轮播间隔（秒）"),
    translate("每张轮播图的停留时长（秒）。例如填 5 就是每 5 秒切换一张。仅当“轮播图片”开启且多于 1 张时生效。范围 1 ~ 60。"))
o.default = "5"
o.datatype = "uinteger"
o.rmempty = false

o = s:option(ListValue, "_clear", translate("清空轮播图片"),
    translate("选择“清空”并保存，将删除所有已上传的轮播图片（顶部横幅不受影响）。"))
o:value("0", translate("保留"))
o:value("1", translate("清空"))
o.default = "0"
o.rmempty = false
o.cfgvalue = function(self, section) return "0" end
o.write = function(self, section, value)
    if value == "1" then
        local existing = read_file(IMG_LIST) or ""
        for line in existing:gmatch("[^\r\n]+") do
            line = line:match("^%s*(.-)%s*$")
            if line ~= "" and line:sub(1, 1) == "/" then
                os.remove(CFG_DIR .. line)
            end
        end
        write_file(IMG_LIST, "")
        bump_rev()
    end
end

-- ---------- 页面外观 ----------
-- 网页背景颜色：用 Value（原生存 UCI，与「轮播间隔」同机制；DummyValue 不会提交）
o = s:option(Value, "bg_color", translate("网页背景颜色"),
    translate("认证页面的背景颜色。点击左侧色块取色，或在右侧直接输入十六进制颜色（如 #f0f4ff）。默认白色，与当前效果一致。"))
o.template = "custom_portal_bgcolor"
o.rmempty  = true

o = s:option(ListValue, "show_border", translate("是否显示网页边框"),
    translate("默认“不显示”，内容铺满页面、可显示更多内容；选择“显示”则内容包裹在带边框的卡片中。"))
o:value("1", translate("显示"))
o:value("0", translate("不显示"))
o.default = "0"
o.rmempty = false

-- ---------- 提交后处理 ----------
-- 记录页面加载时的开关值，仅在“开关状态真正改变”时才重启门户/防火墙，
-- 避免仅编辑文字/图片/有效期时清掉已确认访客的授权。
local initial_enabled = uci.cursor():get("guestportal", "portal", "enabled") or "0"

local function do_apply()
    local now = uci.cursor():get("guestportal", "portal", "enabled") or "0"
    if now ~= initial_enabled then
        local act = (now == "1") and "on" or "off"
        sys.call(string.format("(sleep 1; /usr/sbin/guestportal_ctl %s) >/dev/null 2>&1 &", act))
    end
end

-- 「保存并应用」直接在本请求内完成 commit + apply（apply_on_parse = false）。
-- 默认(nil)路径会把真正的 apply 交给前端 XHR 补做，而那时 commit 已清空
-- staging，XHR 得到 204，就会误弹“没有待应用的更改”（文件型修改其实已生效）。
m.apply_on_parse = false

function m.on_after_commit(self)
    do_apply()
    -- cgi-upload 落盘默认 600，保存时统一刷新为 644，确保门户页可正常输出图片
    sys.call("chmod 644 /www/portal/* 2>/dev/null")
    -- bump_rev 置位时补写 rev（先留在 staging），由随后的 uci:apply(false) 一并 commit，
    -- 不会残留“未保存的更改”
    if rev_touched then
        sys.call(string.format("uci -q set guestportal.portal.rev=%d", os.time()))
    end
end

return m
