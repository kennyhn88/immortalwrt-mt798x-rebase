'use strict';
'require view';
'require dom';
'require form';
'require rpc';
'require fs';
'require ui';

const isReadonlyView = !L.hasViewPermission();

const callSystemValidateFirmwareImage = rpc.declare({
	object: 'system',
	method: 'validate_firmware_image',
	params: [ 'path' ],
	expect: { '': { valid: false, forcable: true } }
});

function getBlockDevice(name) {
	const diskPatterns = [
		/^(sd[a-z]+)$/,
		/^(sd[a-z]+)\d+$/,
		/^(vd[a-z]+)$/,
		/^(vd[a-z]+)\d+$/,
		/^(xvd[a-z]+)$/,
		/^(xvd[a-z]+)\d+$/,
		/^(hd[a-z]+)$/,
		/^(hd[a-z]+)\d+$/,
		/^(mmcblk\d+)$/,
		/^(mmcblk\d+)p\d+$/,
		/^(nvme\d+n\d+)$/,
		/^(nvme\d+n\d+)p\d+$/
	];

	for (const pattern of diskPatterns) {
		const match = name.match(pattern);

		if (match)
			return match[1];
	}

	return null;
}

function findMountedDisk(procmounts) {
	const preferredMounts = new Set([ '/', '/rom', '/boot', '/boot/efi' ]);
	const mountedDisks = new Set();

	procmounts.split(/\n/).forEach(function(ln) {
		const fields = ln.trim().split(/\s+/);
		const source = fields[0];
		const target = fields[1];

		if (!preferredMounts.has(target) || !source || !source.startsWith('/dev/'))
			return;

		const disk = getBlockDevice(source.substring(5));

		if (disk)
			mountedDisks.add(disk);
	});

	return mountedDisks;
}

function findStorageSize(procmtd, procpart, procmounts) {
	let kernsize = 0, rootsize = 0, wholesize = 0;

	procmtd.split(/\n/).forEach(function(ln) {
		const match = ln.match(/^mtd\d+: ([0-9a-f]+) [0-9a-f]+ "(.+)"$/);
		const size = match ? parseInt(match[1], 16) : 0;

		switch (match ? match[2] : '') {
		case 'linux':
		case 'firmware':
			if (size > wholesize)
				wholesize = size;
			break;

		case 'kernel':
		case 'kernel0':
			kernsize = size;
			break;

		case 'rootfs':
		case 'rootfs0':
		case 'ubi':
		case 'ubi0':
			rootsize = size;
			break;
		}
	});

	if (wholesize > 0)
		return wholesize;
	else if (kernsize > 0 && rootsize > kernsize)
		return kernsize + rootsize;

	const mountedDisks = findMountedDisk(procmounts);
	const disks = {};
	const partitionedDisks = new Set();

	procpart.split(/\n/).forEach(function(ln) {
		const match = ln.match(/^\s*\d+\s+\d+\s+(\d+)\s+(\S+)$/);
		if (!match)
			return;

		const size = parseInt(match[1], 10) * 1024;
		const name = match[2];
		const disk = getBlockDevice(name);

		if (!disk || size <= 2048 * 1024)
			return;

		if (name == disk) {
			disks[disk] = size;
			return;
		}

		partitionedDisks.add(disk);
	});

	for (const disk of mountedDisks) {
		if (disks[disk] > wholesize)
			wholesize = disks[disk];
	}

	if (wholesize > 0)
		return wholesize;

	for (const disk of partitionedDisks) {
		if (disks[disk] > wholesize)
			wholesize = disks[disk];
	}

	return wholesize;
}


function loadEmmcPartitions() {
	const devices = Object.create(null);

	return L.resolveDefault(fs.list('/sys/class/block'), []).then(entries =>
		Promise.all(entries.filter(entry => /^mmcblk\d+(?:p\d+|boot[01])$/.test(entry.name)).map(async entry => {
			const name = entry.name;
			const disk = name.match(/^(mmcblk\d+)/)[1];
			devices[disk] ??= L.resolveDefault(fs.trimmed(`/sys/class/block/${disk}/device/type`), '');
			if (await devices[disk] != 'MMC')
				return null;

			const [ uevent, sectors ] = await Promise.all([
				L.resolveDefault(fs.read(`/sys/class/block/${name}/uevent`), ''),
				L.resolveDefault(fs.trimmed(`/sys/class/block/${name}/size`), '0')
			]);
			const size = +sectors * 512;
			if (!Number.isSafeInteger(size) || size <= 0)
				return null;

			return { device: name, name: uevent.match(/^PARTNAME=(.+)$/m)?.[1] || name, size };
		}))
	).then(partitions => partitions.filter(Boolean).sort((a, b) => L.naturalCompare(a.device, b.device)));
}

const mapdata = { actions: {}, config: {} };

return view.extend({
	load() {
		const tasks = [
			L.resolveDefault(fs.stat('/lib/upgrade/platform.sh'), {}),
			fs.trimmed('/proc/sys/kernel/hostname'),
			fs.trimmed('/proc/mtd'),
			fs.trimmed('/proc/partitions'),
			fs.trimmed('/proc/mounts'),
			loadEmmcPartitions()
		];

		return Promise.all(tasks);
	},

	handleBackup(ev) {
		const form = E('form', {
			method: 'post',
			action: L.env.cgi_base + '/cgi-backup',
			enctype: 'application/x-www-form-urlencoded'
		}, E('input', { type: 'hidden', name: 'sessionid', value: rpc.getSessionID() }));

		ev.currentTarget.parentNode.appendChild(form);

		form.submit();
		form.parentNode.removeChild(form);
	},

	handleFirstboot(ev) {
		if (!confirm(_('Do you really want to erase all settings?')))
			return;

		ui.showModal(_('Erasing...'), [
			E('p', { 'class': 'spinning' }, _('The system is erasing the configuration partition now and will reboot itself when finished.'))
		]);

		/* Currently the sysupgrade rpc call will not return, hence no promise handling */
		fs.exec('/sbin/firstboot', [ '-r', '-y' ]);

		ui.awaitReconnect('192.168.168.1', 'immortalwrt.lan');
	},

	handleRestore(ev) {
		return ui.uploadFile('/tmp/backup.tar.gz', ev.target)
			.then(L.bind(function(btn, res) {
				btn.firstChild.data = _('Checking archive…');
				return fs.exec('/bin/tar', [ '-tzf', '/tmp/backup.tar.gz' ]);
			}, this, ev.target))
			.then(L.bind(function(btn, res) {
				if (res.code != 0) {
					ui.addNotification(null, E('p', _('The uploaded backup archive is not readable')));
					return fs.remove('/tmp/backup.tar.gz');
				}

				ui.showModal(_('Apply backup?'), [
					E('p', _('The uploaded backup archive appears to be valid and contains the files listed below. Press "Continue" to restore the backup and reboot, or "Cancel" to abort the operation.')),
					E('pre', {}, [ res.stdout ]),
					E('div', { 'class': 'right' }, [
						E('button', {
							'class': 'btn',
							'click': ui.createHandlerFn(this, function(ev) {
								return fs.remove('/tmp/backup.tar.gz').finally(ui.hideModal);
							})
						}, [ _('Cancel') ]), ' ',
						E('button', {
							'class': 'btn cbi-button-action important',
							'click': ui.createHandlerFn(this, 'handleRestoreConfirm', btn)
						}, [ _('Continue') ])
					])
				]);
			}, this, ev.target))
			.catch(function(e) { ui.addNotification(null, E('p', e.message)) })
			.finally(L.bind(function(btn, input) {
				btn.firstChild.data = _('Upload archive...');
			}, this, ev.target));
	},

	handleRestoreConfirm(btn, ev) {
		return fs.exec('/sbin/sysupgrade', [ '--restore-backup', '/tmp/backup.tar.gz' ])
			.then(L.bind(function(btn, res) {
				if (res.code != 0) {
					ui.addNotification(null, [
						E('p', _('The restore command failed with code %d').format(res.code)),
						res.stderr ? E('pre', {}, [ res.stderr ]) : ''
					]);
					L.raise('Error', 'Unpack failed');
				}

				btn.firstChild.data = _('Rebooting…');
				return fs.exec('/sbin/reboot');
			}, this, ev.target))
			.then(L.bind(function(res) {
				if (res.code != 0) {
					ui.addNotification(null, E('p', _('The reboot command failed with code %d').format(res.code)));
					L.raise('Error', 'Reboot failed');
				}

				ui.showModal(_('Rebooting…'), [
					E('p', { 'class': 'spinning' }, _('The system is rebooting now. If the restored configuration changed the current LAN IP address, you might need to reconnect manually.'))
				]);

				ui.awaitReconnect(window.location.host, '192.168.168.1', 'immortalwrt.lan');
			}, this))
			.catch(function(e) { ui.addNotification(null, E('p', e.message)) })
			.finally(function() { btn.firstChild.data = _('Upload archive...') });
	},

	handleBlock(hostname, selector, ev) {
		const block = dom.parent(ev.target, '.cbi-section').querySelector('[data-name="%s"] select'.format(selector));
		const device = selector == 'mtdselect' ? 'mtdblock' + block.value : block.value;
		const name = block.selectedOptions[0].text.replace(/([^a-zA-Z0-9]+)/g, '-');
		const id = selector == 'mtdselect' ? 'mtd' + block.value : device;
		const form = E('form', {
			'method': 'post',
			'action': L.env.cgi_base + '/cgi-download',
			'enctype': 'application/x-www-form-urlencoded'
		}, [
			E('input', { 'type': 'hidden', 'name': 'sessionid', 'value': rpc.getSessionID() }),
			E('input', { 'type': 'hidden', 'name': 'path',      'value': '/dev/' + device }),
			E('input', { 'type': 'hidden', 'name': 'filename',  'value': '%s.%s.%s.bin'.format(hostname, id, name) })
		]);

		ev.currentTarget.parentNode.appendChild(form);

		form.submit();
		form.parentNode.removeChild(form);
	},

	handleSysupgrade(storage_size, has_rootfs_data, ev) {
		return ui.uploadFile('/tmp/firmware.bin', ev.target.firstChild)
			.then(L.bind(function(btn, reply) {
				btn.firstChild.data = _('Checking image…');

				ui.showModal(_('Checking image…'), [
					E('span', { 'class': 'spinning' }, _('Verifying the uploaded image file.'))
				]);

				return callSystemValidateFirmwareImage('/tmp/firmware.bin')
					.then(function(res) { return [ reply, res ]; });
			}, this, ev.target))
			.then(L.bind(function(btn, reply) {
				return fs.exec('/sbin/sysupgrade', [ '--test', '/tmp/firmware.bin' ])
					.then(function(res) { reply.push(res); return reply; });
			}, this, ev.target))
			.then(L.bind(function(btn, res) {
				/* sysupgrade opts table  [0]:checkbox element [1]:check condition [2]:args to pass */
				const opts = {
				    keep : [ E('input', { type: 'checkbox' }), false, '-n' ],
				    force : [ E('input', { type: 'checkbox' }), true, '--force' ],
				    skip_orig : [ E('input', { type: 'checkbox' }), true, '-u' ],
				    backup_pkgs : [ E('input', { type: 'checkbox' }), true, '-k' ],
				    },
				    is_valid = res[1].valid,
				    is_forceable = res[1].forceable,
				    allow_backup = res[1].allow_backup,
				    is_too_big = (storage_size > 0 && res[0].size > storage_size),
				    body = [];

				body.push(E('p', _("The flash image was uploaded. Below is the checksum and file size listed, compare them with the original file to ensure data integrity. <br /> Click 'Continue' below to start the flash procedure.")));
				body.push(E('ul', {}, [
					res[0].size ? E('li', {}, '%s: %1024.2mB'.format(_('Size'), res[0].size)) : '',
					res[0].checksum ? E('li', {}, '%s: %s'.format(_('MD5'), res[0].checksum)) : '',
					res[0].sha256sum ? E('li', {}, '%s: %s'.format(_('SHA256'), res[0].sha256sum)) : ''
				]));

				body.push(E('p', {}, E('label', { 'class': 'btn' }, [
					opts.keep[0], ' ', _('Keep settings and retain the current configuration')
				])));

				if (!is_valid || is_too_big)
					body.push(E('hr'));

				if (is_too_big)
					body.push(E('p', { 'class': 'alert-message' }, [
						_('It appears that you are trying to flash an image that does not fit into the flash memory, please verify the image file!')
					]));

				if (!is_valid)
					body.push(E('p', { 'class': 'alert-message' }, [
						res[2].stderr ? res[2].stderr : '',
						res[2].stderr ? E('br') : '',
						res[2].stderr ? E('br') : '',
						_('The uploaded image file does not contain a supported format. Make sure that you choose the generic image format for your platform.')
					]));

				if (!allow_backup) {
					body.push(E('p', { 'class': 'alert-message' }, [
						_('The uploaded firmware does not allow keeping current configuration.')
					]));
					opts.keep[0].disabled = true;
				} else {
					opts.keep[0].checked = true;

					if (has_rootfs_data) {
						body.push(E('p', {}, E('label', { 'class': 'btn' }, [
							opts.skip_orig[0], ' ', _('Skip from backup files that are equal to those in /rom')
						])));
					}

					body.push(E('p', {}, E('label', { 'class': 'btn' }, [
						opts.backup_pkgs[0], ' ', _('Include in backup a list of current installed packages at /etc/backup/installed_packages.txt')
					])));
					opts.backup_pkgs[0].checked = true;
				};

				const cntbtn = E('button', {
					'class': 'btn cbi-button-action important',
					'click': ui.createHandlerFn(this, 'handleSysupgradeConfirm', btn, opts),
				}, [ _('Continue') ]);

				if (res[2].code != 0) {
					body.push(E('p', { 'class': 'alert-message danger' }, E('label', {}, [
						_('Image check failed:'),
						E('br'), E('br'),
						res[2].stderr
					])));
				};

				if ((!is_valid || is_too_big || res[2].code != 0) && is_forceable) {
					body.push(E('p', {}, E('label', { 'class': 'btn alert-message danger' }, [
						opts.force[0], ' ', _('Force upgrade'),
						E('br'), E('br'),
						_('Select \'Force upgrade\' to flash the image even if the image format check fails. Use only if you are sure that the firmware is correct and meant for your device!')
					])));
					cntbtn.disabled = true;
				};


				body.push(E('div', { 'class': 'right' }, [
					E('button', {
						'class': 'btn',
						'click': ui.createHandlerFn(this, function(ev) {
							return fs.remove('/tmp/firmware.bin').finally(ui.hideModal);
						})
					}, [ _('Cancel') ]), ' ', cntbtn
				]));

				opts.force[0].addEventListener('change', function(ev) {
					cntbtn.disabled = !ev.target.checked;
				});

				opts.keep[0].addEventListener('change', function(ev) {
					opts.skip_orig[0].disabled = !ev.target.checked;
					opts.backup_pkgs[0].disabled = !ev.target.checked;
					if (ev.target.checked == false){
						opts.skip_orig[0].checked =false
						opts.backup_pkgs[0].checked =false
					}

				});

				ui.showModal(_('Flash image?'), body);
			}, this, ev.target))
			.catch(function(e) { ui.addNotification(null, E('p', e.message)) })
			.finally(L.bind(function(btn) {
				btn.firstChild.data = _('Flash image...');
			}, this, ev.target));
	},

	handleSysupgradeConfirm(btn, opts, ev) {
		btn.firstChild.data = _('Flashing…');

		ui.showModal(_('Flashing…'), [
			E('p', { 'class': 'spinning' }, _('The system is flashing now.<br /> DO NOT POWER OFF THE DEVICE!<br /> Wait a few minutes before you try to reconnect. It might be necessary to renew the address of your computer to reach the device again, depending on your settings.'))
		]);

		const args = [];

		for (let key in opts)
			/* if checkbox == condition add args to sysupgrade */
			if (opts[key][0].checked == opts[key][1])
				args.push(opts[key][2]);

		args.push('/tmp/firmware.bin');

		/* Currently the sysupgrade rpc call will not return, hence no promise handling */
		fs.exec('/sbin/sysupgrade', args);

		if (opts['keep'][0].checked)
			ui.awaitReconnect(window.location.host);
		else
			ui.awaitReconnect('192.168.168.1', 'immortalwrt.lan');
	},

	handleBackupList(ev) {
		return fs.exec('/sbin/sysupgrade', [ '--list-backup' ]).then(function(res) {
			if (res.code != 0) {
				ui.addNotification(null, [
					E('p', _('The sysupgrade command failed with code %d').format(res.code)),
					res.stderr ? E('pre', {}, [ res.stderr ]) : ''
				]);
				L.raise('Error', 'Sysupgrade failed');
			}

			ui.showModal(_('Backup file list'), [
				E('p', _('Below is the determined list of files to backup. It consists of changed configuration files marked by opkg, essential base files and the user defined backup patterns.')),
				E('ul', {}, (res.stdout || '').trim().split(/\n/).map(function(ln) { return E('li', {}, ln) })),
				E('div', { 'class': 'right' }, [
					E('button', {
						'class': 'btn',
						'click': ui.hideModal
					}, [ _('Dismiss') ])
				])
			], 'cbi-modal');
		});
	},

	handleBackupSave(m, ev) {
		return m.save(function() {
			return fs.write('/etc/sysupgrade.conf', mapdata.config.editlist.trim().replace(/\r\n/g, '\n') + '\n');
		}).then(function() {
			ui.addNotification(null, E('p', _('Contents have been saved.')), 'info');
		}).catch(function(e) {
			ui.addNotification(null, E('p', _('Unable to save contents: %s').format(e)));
		});
	},

	render([p_fstat, hostname, procmtd, procpart, procmounts, emmcPartitions]) {
		const has_sysupgrade = (p_fstat.type == 'file');
		const has_rootfs_data = (procmtd.match(/"rootfs_data"/) != null) || (procmounts.match("overlayfs:/overlay / ") != null);
		const storage_size = findStorageSize(procmtd, procpart, procmounts);
		let m, s, o, ss;

		m = new form.JSONMap(mapdata, _('Flash operations'));
		m.tabbed = true;
		m.readonly = isReadonlyView;

		s = m.section(form.NamedSection, 'actions', _('Actions'));


		o = s.option(form.SectionValue, 'actions', form.NamedSection, 'actions', 'actions', _('Backup'), _('Click "Generate archive" to download a tar archive of the current configuration files.'));
		ss = o.subsection;

		o = ss.option(form.Button, 'dl_backup', _('Download backup'));
		o.inputstyle = 'action important';
		o.inputtitle = _('Generate archive');
		o.onclick = this.handleBackup;


		o = s.option(form.SectionValue, 'actions', form.NamedSection, 'actions', 'actions', _('Restore'), _('To restore configuration files, you can upload a previously generated backup archive here. To reset the firmware to its initial state, click "Perform reset" (only possible with squashfs images).'));
		ss = o.subsection;

		if (has_rootfs_data) {
			o = ss.option(form.Button, 'reset', _('Reset to defaults'));
			o.inputstyle = 'negative important';
			o.inputtitle = _('Perform reset');
			o.onclick = this.handleFirstboot;
		}

		o = ss.option(form.Button, 'restore', _('Restore backup'), _('Custom files (certificates, scripts) may remain on the system. To prevent this, perform a factory-reset first.'));
		o.inputstyle = 'action important';
		o.inputtitle = _('Upload archive...');
		o.onclick = L.bind(this.handleRestore, this);


		const mtdblocks = [];
		procmtd.split(/\n/).forEach(function(ln) {
			const match = ln.match(/^mtd(\d+): .+ "(.+?)"$/);
			if (match)
				mtdblocks.push(match[1], match[2]);
		});

		if (mtdblocks.length) {
			o = s.option(form.SectionValue, 'actions', form.NamedSection, 'actions', 'actions', _('Save mtdblock contents'), _('Click "Save mtdblock" to download specified mtdblock file. (NOTE: THIS FEATURE IS FOR PROFESSIONALS! )'));
			ss = o.subsection;

			o = ss.option(form.ListValue, 'mtdselect', _('Choose mtdblock'));

			for (var i = 0; i < mtdblocks.length; i += 2)
				o.value(mtdblocks[i], mtdblocks[i+1]);

			o = ss.option(form.Button, 'mtddownload', _('Download mtdblock'));
			o.inputstyle = 'action important';
			o.inputtitle = _('Save mtdblock');
			o.onclick = L.bind(this.handleBlock, this, hostname, 'mtdselect');
		}


		if (emmcPartitions.length) {
			o = s.option(form.SectionValue, 'actions', form.NamedSection, 'actions', 'actions', '导出 eMMC 分区', '下载所选 eMMC 分区的原始内容。');
			ss = o.subsection;

			o = ss.option(form.ListValue, 'emmcselect', '选择 eMMC 分区');
			for (const partition of emmcPartitions)
				o.value(partition.device, '%s (%s, %1024.2mB)'.format(partition.name, partition.device, partition.size));

			o = ss.option(form.Button, 'emmcdl', '下载 eMMC 分区');
			o.inputstyle = 'action important';
			o.inputtitle = '导出分区';
			o.onclick = L.bind(this.handleBlock, this, hostname, 'emmcselect');
		}

		o = s.option(form.SectionValue, 'actions', form.NamedSection, 'actions', 'actions', _('Flash new firmware image'),
			has_sysupgrade
				? _('Upload a sysupgrade-compatible image here to replace the running firmware.')
				: _('Sorry, there is no sysupgrade support present; a new firmware image must be flashed manually. Please refer to the wiki for device specific install instructions.'));

		ss = o.subsection;

		if (has_sysupgrade) {
			o = ss.option(form.Button, 'sysupgrade', _('Image'));
			o.inputstyle = 'action important';
			o.inputtitle = _('Flash image...');
			o.onclick = L.bind(this.handleSysupgrade, this, storage_size, has_rootfs_data);
		}


		s = m.section(form.NamedSection, 'config', 'config', _('Configuration'), _('This is a list of shell glob patterns for matching files and directories to include during sysupgrade. Modified files in /etc/config/ and certain other configurations are automatically preserved.'));
		s.render = L.bind(function(view /*, ... */) {
			return form.NamedSection.prototype.render.apply(this, this.varargs(arguments, 1))
				.then(L.bind(function(node) {
					node.appendChild(E('div', { 'class': 'cbi-page-actions' }, [
						E('button', {
							'class': 'cbi-button cbi-button-save',
							'click': ui.createHandlerFn(view, 'handleBackupSave', this.map),
							'disabled': isReadonlyView || null
						}, [ _('Save') ])
					]));

					return node;
				}, this));
		}, s, this);

		o = s.option(form.Button, 'showlist', _('Show current backup file list'));
		o.inputstyle = 'action';
		o.inputtitle = _('Open list...');
		o.onclick = L.bind(this.handleBackupList, this);

		o = s.option(form.TextValue, 'editlist');
		o.forcewrite = true;
		o.rows = 30;
		o.load = function(section_id) {
			return L.resolveDefault(fs.read('/etc/sysupgrade.conf'), '');
		};


		return m.render().then(L.bind(function(node) {
			node.appendChild(this.renderOtaSection());
			return node;
		}, this));
	},

	/* 在线更新 (OTA) 状态区: 与 系统 > 在线更新 页的"在线更新"区相同,
	   直接嵌在 备份与更新 页下方, 方便在同一个页面检查/下载/更新固件。
	   调用的接口与在线更新页完全一致 (admin/system/ota/check/download/update)。 */
	renderOtaSection() {
		const checkUrl = L.url('admin', 'system', 'ota', 'check');
		const dlUrl = L.url('admin', 'system', 'ota', 'download');
		const statusUrl = L.url('admin', 'system', 'ota', 'status');
		const upUrl = L.url('admin', 'system', 'ota', 'update');

		const elTag = E('td', {}, '-');
		const elKernelText = E('span', {}, '-');
		const btnKernel = E('input', { 'type': 'button', 'class': 'btn cbi-button', 'value': _('更新内核'), 'style': 'display:none;margin-left:10px' });
		const elKernel = E('td', {}, [ elKernelText, btnKernel ]);
		const elStatus = E('td', {}, '-');
		const elKernelCmd = E('td', { 'style': 'font-family:monospace;word-break:break-all' }, '-');
		const rowKernelCmd = E('tr', { 'style': 'display:none' }, [ E('td', {}, _('更新内核 (SSH)')), elKernelCmd ]);
		const elMsg = E('div', { 'style': 'white-space:pre-wrap;word-break:break-all;color:#666' });
		/* 一个按钮三态: 检查更新 -> 下载固件 -> 更新并重启, 永远显示下一步操作 */
		const btnAction = E('input', { 'type': 'button', 'class': 'btn cbi-button cbi-button-apply', 'value': _('检查更新') });

		let latest = null;
		let dlInfo = null; /* 下载完成后的文件信息 (给确认弹窗用) */
		let state = 'check'; /* check -> download -> update */
		let kernelAutoUpdate = false; /* 点「更新内核」后下载, 下载完自动弹确认框 */

		function setMsg(t) { elMsg.textContent = t; }

		function setState(s) {
			state = s;
			if (s === 'check') {
				btnAction.value = _('检查更新');
				btnAction.className = 'btn cbi-button cbi-button-apply';
			} else if (s === 'download') {
				btnAction.value = _('下载固件');
				btnAction.className = 'btn cbi-button';
			} else if (s === 'update') {
				btnAction.value = _('更新并重启');
				btnAction.className = 'btn cbi-button cbi-button-reset';
			}
		}

		function doCheck() {
			btnAction.disabled = true;
			kernelAutoUpdate = false;
			setMsg(_('正在检查…'));
			fetch(checkUrl).then(function(res) { return res.json(); }).then(function(r) {
				btnAction.disabled = false;
				if (!r || !r.ok) { setMsg(_('检查失败: ') + (r && r.error ? r.error : _('无响应'))); return; }
				latest = r;
				elTag.textContent = r.latest_tag || '-';
				elKernelText.textContent = r.latest_kernel || '-';
				elStatus.textContent = r.reason || '-';
				if (r.kernel_changed && r.fit_url) {
					var fitName = r.fit_url.split('/').pop();
					elKernelCmd.textContent = 'cd /tmp && curl -fSL -O ' + r.fit_url + ' && dd if=' + fitName + ' of=/dev/mmcblk0p6 bs=1M conv=fsync';
					rowKernelCmd.style.display = '';
					btnKernel.style.display = '';
				} else {
					rowKernelCmd.style.display = 'none';
					btnKernel.style.display = 'none';
				}
				if (r.update_available) {
					setMsg(_('发现新版本 ') + r.latest_tag + '。\n' +
						(r.kernel_changed ? _('内核版本会变, 更新时会重写 p6。\n') : _('内核版本不变, 只刷 rootfs, 不动 p6。\n')) +
						_('点「下载固件」下载并校验。'));
					setState('download');
				} else {
					setMsg(_('已是最新版本。'));
					setState('check');
				}
			}).catch(function(e) {
				btnAction.disabled = false;
				setMsg(_('检查失败: ') + e.message);
			});
		}

		function doDownload() {
			btnAction.disabled = true;
			setMsg(_('正在下载固件, 200MB 左右请稍等…'));
			/* 下载超过 uhttpd 60 秒 script_timeout 会被掐掉 (返回 HTML 错误页),
			   所以先启动后台下载 (立即返回), 再每 3 秒轮询一次状态。 */
			fetch(dlUrl).then(function(res) { return res.json(); }).then(function(r) {
				if (!r || !r.ok) { setMsg(_('下载启动失败: ') + (r && r.error ? r.error : _('无响应'))); btnAction.disabled = false; return; }
				pollStatus(0);
			}).catch(function(e) {
				setMsg(_('下载启动失败: ') + e.message);
				btnAction.disabled = false;
			});
		}

		function pollStatus(n) {
			/* 最多轮询 15 分钟 (300 次 x 3 秒), 超时认为下载进程已死 */
			if (n >= 300) { setMsg(_('下载超时 (15 分钟无结果), 请重试。')); btnAction.disabled = false; kernelAutoUpdate = false; return; }
			fetch(statusUrl).then(function(res) { return res.json(); }).then(function(r) {
				if (!r || !r.ok) { setMsg(_('下载失败: ') + (r && r.error ? r.error : _('无响应'))); btnAction.disabled = false; kernelAutoUpdate = false; return; }
				if (r.status === 'downloading') {
					var mb = (r.downloaded / 1048576).toFixed(1);
					setMsg(_('正在下载固件…已下载 ') + mb + ' MB, 请稍等…');
					setTimeout(function() { pollStatus(n + 1); }, 3000);
					return;
				}
				/* 下载结束 (r 就是 download 的最终 JSON, 带 bin_path/bin_sha256 等) */
				dlInfo = r;
				let t = _('下载完成: ') + r.bin_path + '\nSHA256: ' + r.bin_sha256 + '\n' + _('校验: ') + (r.verified ? _('通过') : _('未校验'));
				if (r.warning) t += '\n' + _('注意: ') + r.warning;
				if (r.fit_downloaded) t += '\n' + _('FIT 内核文件已下载 (内核会变)。');
				setMsg(t + '\n' + _('确认无误后点「更新并重启」。'));
				btnAction.disabled = false;
				setState('update');
				/* 点「更新内核」触发的下载: 下载完直接弹确认框, 不用再点一次 */
				if (kernelAutoUpdate) {
					kernelAutoUpdate = false;
					showUpdateConfirm();
				}
			}).catch(function(e) {
				setMsg(_('下载状态查询失败: ') + e.message);
				btnAction.disabled = false;
				kernelAutoUpdate = false;
			});
		}

		/* 更新确认弹窗: 和 LuCI 刷写固件的 "Flash image?" 弹窗一样,
		   显示文件大小/MD5/SHA256 和三个选项, 点"继续"才真正更新 */
		function showUpdateConfirm() {
			const opts = {
				keep: [ E('input', { type: 'checkbox' }), true ],
				skip_orig: [ E('input', { type: 'checkbox' }), false ],
				backup_pkgs: [ E('input', { type: 'checkbox' }), true ]
			};
			const body = [];
			body.push(E('p', _('固件文件已下载。下面是固件文件的校验和及大小, 将它们与原始文件进行比较以确保数据完整。确认无误后, 点击"继续"开始刷入新固件。')));
			body.push(E('ul', {}, [
				(dlInfo && dlInfo.bin_size) ? E('li', {}, '%s: %1024.2mB'.format(_('大小'), dlInfo.bin_size)) : '',
				(dlInfo && dlInfo.bin_md5) ? E('li', {}, '%s: %s'.format(_('MD5'), dlInfo.bin_md5)) : '',
				(dlInfo && dlInfo.bin_sha256) ? E('li', {}, '%s: %s'.format(_('SHA256'), dlInfo.bin_sha256)) : ''
			]));
			body.push(E('p', {}, E('label', { 'class': 'btn' }, [
				opts.keep[0], ' ', _('保留设置并继续使用当前配置')
			])));
			opts.keep[0].checked = true;
			body.push(E('p', {}, E('label', { 'class': 'btn' }, [
				opts.skip_orig[0], ' ', _('不备份与 /rom 目录下文件相同的文件')
			])));
			body.push(E('p', {}, E('label', { 'class': 'btn' }, [
				opts.backup_pkgs[0], ' ', _('将当前安装的包列表备份在 /etc/backup/installed_packages.txt')
			])));
			opts.backup_pkgs[0].checked = true;
			opts.keep[0].addEventListener('change', function(ev) {
				opts.skip_orig[0].disabled = !ev.target.checked;
				opts.backup_pkgs[0].disabled = !ev.target.checked;
				if (ev.target.checked == false) {
					opts.skip_orig[0].checked = false;
					opts.backup_pkgs[0].checked = false;
				}
			});
			body.push(E('div', { 'class': 'right' }, [
				E('button', {
					'class': 'btn',
					'click': ui.hideModal
				}, [ _('取消') ]), ' ',
				E('button', {
					'class': 'btn cbi-button-action important',
					'click': function() {
						ui.hideModal();
						doUpdate(
							opts.keep[0].checked ? '1' : '0',
							opts.skip_orig[0].checked ? '1' : '0',
							opts.backup_pkgs[0].checked ? '1' : '0'
						);
					}
				}, [ _('继续') ])
			]));
			ui.showModal(_('刷写固件?'), body);
		}

		function doUpdate(keep, skip_orig, backup_pkgs) {
			btnAction.disabled = true;
			setMsg(_('正在更新, 路由器即将重启, 请等待 2-3 分钟后重新打开页面。'));
			const q = '?keep=' + (keep || '1') + '&skip_orig=' + (skip_orig || '0') + '&backup_pkgs=' + (backup_pkgs || '1');
			fetch(upUrl + q).then(function(res) { return res.json(); }).then(function(r) {
				if (r && r.msg) setMsg(r.msg);
			}).catch(function(e) {
				setMsg(_('更新请求已发出, 路由器即将重启。'));
			});
		}

		btnAction.addEventListener('click', function() {
			if (state === 'check') doCheck();
			else if (state === 'download') doDownload();
			else if (state === 'update') showUpdateConfirm();
		});

		/* 「更新内核」按钮: 只在新固件内核变了时显示在内核版本号后面。
		   点它就走下载 -> 确认 -> 更新, 和「更新并重启」同一条后端
		   (下载 FIT、写 p6、刷 rootfs 一起做, 避免内核/rootfs 版本不匹配)。
		   还没下载时点它: 先下载, 下载完自动弹确认框。 */
		btnKernel.addEventListener('click', function() {
			if (state === 'update') {
				showUpdateConfirm();
			} else if (state === 'download') {
				kernelAutoUpdate = true;
				doDownload();
			}
		});

		// 打开页面自动检查一次 (与在线更新页一致)
		doCheck();

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('在线更新')),
			E('table', { 'class': 'table' }, [
				E('tr', {}, [ E('td', { 'style': 'width:160px' }, _('Release')), elTag ]),
				E('tr', {}, [ E('td', {}, _('内核版本')), elKernel ]),
				rowKernelCmd,
				E('tr', {}, [ E('td', {}, _('状态')), elStatus ])
			]),
			E('div', { 'style': 'margin:10px 0' }, [ btnAction ]),
			elMsg
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
