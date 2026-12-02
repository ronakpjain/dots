local M = {}

function M.today(on_result)
	local source = vim.api.nvim_get_runtime_file("calendar/events.swift", false)[1]
	if not source or vim.fn.executable("/usr/bin/swiftc") == 0 then
		on_result(nil, "Apple Calendar requires the macOS Swift compiler.")
		return
	end

	local plist = vim.fs.joinpath(vim.fs.dirname(source), "Info.plist")
	local signature =
		vim.fn.sha256(table.concat(vim.fn.readfile(source), "\n") .. table.concat(vim.fn.readfile(plist), "\n"))
	local cache = vim.fs.joinpath(vim.fn.stdpath("cache"), "notes-calendar")
	local helper = vim.fs.joinpath(cache, signature)

	local function read_events()
		vim.system(
			{ helper },
			{ text = true },
			vim.schedule_wrap(function(result)
				if result.code ~= 0 then
					local message = vim.trim(result.stderr or "")
					on_result(nil, message ~= "" and message or "Could not read Apple Calendar.")
					return
				end
				local ok, events = pcall(vim.json.decode, result.stdout or "")
				if not ok or not vim.islist(events) then
					on_result(nil, "Could not read the Apple Calendar response.")
					return
				end
				on_result(events)
			end)
		)
	end

	if vim.fn.executable(helper) == 1 then
		read_events()
		return
	end

	vim.fn.mkdir(cache, "p", 448)
	local fd, temporary = vim.uv.fs_mkstemp(vim.fs.joinpath(cache, "build-XXXXXX"))
	if not fd then
		on_result(nil, "Could not create the Apple Calendar helper: " .. temporary)
		return
	end
	vim.uv.fs_close(fd)
	local command = {
		"/usr/bin/swiftc",
		"-parse-as-library",
		"-Xlinker",
		"-sectcreate",
		"-Xlinker",
		"__TEXT",
		"-Xlinker",
		"__info_plist",
		"-Xlinker",
		plist,
		source,
		"-o",
		temporary,
	}
	vim.system(
		command,
		{ text = true },
		vim.schedule_wrap(function(result)
			if result.code == 0 and vim.uv.fs_rename(temporary, helper) then
				read_events()
				return
			end
			vim.uv.fs_unlink(temporary)
			on_result(nil, "Could not build the Apple Calendar helper. " .. vim.trim(result.stderr or ""))
		end)
	)
end

return M
