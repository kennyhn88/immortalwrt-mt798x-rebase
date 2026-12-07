-- luci.fs compatibility shim.
-- ucode-based LuCI removed luci.fs, but legacy CBI models
-- (e.g. custom_portal) still do require "luci.fs".
-- custom_portal only uses fs.access() and fs.mkdir(), both
-- provided by nixio.fs. Delegate everything to nixio.fs.
local nixio_fs = require "nixio.fs"
local fs = {}
setmetatable(fs, { __index = nixio_fs })
return fs
