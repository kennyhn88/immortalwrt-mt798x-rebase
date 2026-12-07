module("luci.controller.ota", package.seeall)

function index()
	entry({"admin", "system", "ota"}, template("ota"), _("在线更新"), 60)
	entry({"admin", "system", "ota", "check"}, call("action_check")).leaf = true
	entry({"admin", "system", "ota", "download"}, call("action_download")).leaf = true
	entry({"admin", "system", "ota", "update"}, call("action_update")).leaf = true
end

local function run(cmd)
	local util = require "luci.util"
	local res = util.exec(cmd)
	luci.http.prepare_content("application/json")
	luci.http.write(res and res ~= "" and res or '{"ok":false,"error":"脚本无输出"}')
end

function action_check()
	run("sh /usr/bin/ota-update check")
end

function action_download()
	run("sh /usr/bin/ota-update download")
end

function action_update()
	-- 刷机会重启, 后台跑, 立即返回
	local util = require "luci.util"
	util.exec("sh /usr/bin/ota-update update >/tmp/ota/update-result.json 2>&1 &")
	luci.http.prepare_content("application/json")
	luci.http.write('{"ok":true,"msg":"已开始更新, 路由器即将重启, 请等待 2-3 分钟后重新打开页面"}')
end
