module("luci.controller.ota", package.seeall)

function index()
	-- 在线更新没有独立菜单: 功能只在"备份与更新"页里用 (flash.js 嵌的 OTA 区),
	-- 所以这里不注册 template 页面, 只留 check/download/status/update 四个接口。
	-- dispatcher 按路径解析, 中间 ota 节点由子项自动创建 (satisfied), 接口照常可用;
	-- 菜单 (ui.menu.getChildren) 只显示有 title 的节点, ota 没 title 就不会出现在侧栏里。
	entry({"admin", "system", "ota", "check"}, call("action_check")).leaf = true
	entry({"admin", "system", "ota", "download"}, call("action_download")).leaf = true
	entry({"admin", "system", "ota", "status"}, call("action_status")).leaf = true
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
	-- 200MB 下载超过 uhttpd 60 秒 script_timeout 会被掐掉 (返回 HTML 错误页,
	-- 前端 JSON 解析失败)。改成后台跑, 立即返回, 前端轮询 status。
	local util = require "luci.util"
	util.exec("rm -f /tmp/ota/download-status.json")
	util.exec("sh /usr/bin/ota-update download > /tmp/ota/download-status.json 2>/dev/null &")
	luci.http.prepare_content("application/json")
	luci.http.write('{"ok":true,"started":true}')
end

function action_status()
	run("sh /usr/bin/ota-update status")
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
