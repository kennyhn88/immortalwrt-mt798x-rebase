module("luci.controller.custom_portal", package.seeall)

function index()
    entry({"admin", "services", "custom_portal"},
        cbi("custom_portal"),
        _("自定义门户"), 60).leaf = true
end
