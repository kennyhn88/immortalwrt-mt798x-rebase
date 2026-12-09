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
	-- 确认弹窗传来的选项: keep=1 保留配置(默认), skip_orig=1 跳过 /rom 相同文件, backup_pkgs=1 备份包列表(默认)
	local util = require "luci.util"
	local keep = luci.http.formvalue("keep") or "1"
	local skip = luci.http.formvalue("skip_orig") or "0"
	local pkgs = luci.http.formvalue("backup_pkgs") or "1"
	-- 只允许 0/1, 防止注入
	if keep ~= "0" and keep ~= "1" then keep = "1" end
	if skip ~= "0" and skip ~= "1" then skip = "0" end
	if pkgs ~= "0" and pkgs ~= "1" then pkgs = "1" end
	util.exec(string.format("sh /usr/bin/ota-update update %s %s %s >/tmp/ota/update-result.json 2>&1 &", keep, skip, pkgs))
	luci.http.prepare_content("application/json")
	luci.http.write('{"ok":true,"msg":"已开始更新, 路由器即将重启, 请等待 2-3 分钟后重新打开页面"}')
end
