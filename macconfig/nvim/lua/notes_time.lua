local M = {}
local step = 15
local midnight = 24 * 60

local function clock_label(minutes)
	return ("%02d:%02d"):format(math.floor(minutes / 60), minutes % 60)
end

local function clock_minutes(label)
	local hour, minute = label:match("^(%d+):(%d+)$")
	hour, minute = tonumber(hour), tonumber(minute)
	if hour < 24 and minute < 60 or hour == 24 and minute == 0 then
		return hour * 60 + minute
	end
end

local function time_blocks(lines)
	local blocks = {}
	local heading
	for row, line in ipairs(lines) do
		if heading then
			if line:match("^##?%s") then
				return blocks, heading, row - 1
			end
			local entry = line:gsub("^%s*[-*+]%s+", ""):gsub("–", "-"):gsub("—", "-")
			local start, finish = entry:match("^%s*(%d%d?:%d%d)%s*%-%s*(%d%d?:%d%d)%f[%D]")
			if start then
				start, finish = clock_minutes(start), clock_minutes(finish)
				if start and finish and start < finish then
					blocks[#blocks + 1] = { start = start, finish = finish }
				end
			end
		elseif line:match("^##%s+Time blocks%s*$") then
			heading = row
		end
	end
	return blocks, heading, #lines
end

function M.has_blocks(lines)
	local blocks = time_blocks(lines)
	return #blocks > 0
end

local function editable(buf)
	return vim.bo[buf].modifiable and not vim.bo[buf].readonly
end

local function select_slot(title, blocks, choices, initial, on_choice, on_override)
	local lines = {}
	for time = 0, midnight, step do
		local busy = {}
		for _, block in ipairs(blocks) do
			if block.start < time + step and block.finish > time then
				busy[#busy + 1] = block.title and ("Apple Calendar: " .. block.title:gsub("%c", " ")) or "Note block"
			end
		end
		local marker = choices[time] and "○" or " "
		local details = #busy > 0 and table.concat(busy, " · ") or (choices[time] and "Open" or "")
		local indent = time % 60 == 0 and "" or "  "
		lines[#lines + 1] = (" %s %s%s  %s"):format(marker, indent, clock_label(time), details)
	end

	local calendar = vim.api.nvim_create_buf(false, true)
	vim.bo[calendar].bufhidden = "wipe"
	vim.api.nvim_buf_set_lines(calendar, 0, -1, false, lines)
	vim.bo[calendar].modifiable = false
	local width = math.max(1, math.min(76, vim.o.columns - 4))
	local height = math.max(1, math.min(28, vim.o.lines - 4))
	local win = vim.api.nvim_open_win(calendar, true, {
		relative = "editor",
		row = math.max(0, math.floor((vim.o.lines - height) / 2) - 1),
		col = math.max(0, math.floor((vim.o.columns - width) / 2) - 1),
		width = width,
		height = height,
		style = "minimal",
		border = "rounded",
		title = " " .. title .. " ",
		footer = on_override and " ○ Selectable   Enter: select   o: override   Esc: close "
			or " ○ Selectable   Enter: select   Esc: close ",
	})
	vim.wo[win].cursorline = true
	vim.api.nvim_win_set_cursor(win, { initial / step + 1, 1 })
	vim.cmd("normal! zz")

	local opts = { buffer = calendar, nowait = true, silent = true }
	vim.keymap.set("n", { "<Esc>", "q" }, function()
		vim.api.nvim_win_close(win, true)
	end, opts)
	vim.keymap.set("n", "<CR>", function()
		local time = (vim.api.nvim_win_get_cursor(win)[1] - 1) * step
		if choices[time] then
			vim.api.nvim_win_close(win, true)
			on_choice(time)
		end
	end, opts)
	if on_override then
		vim.keymap.set("n", "o", function()
			local time = (vim.api.nvim_win_get_cursor(win)[1] - 1) * step
			vim.api.nvim_win_close(win, true)
			on_override(time)
		end, opts)
	end
end

local function end_limit(start, blocks)
	local limit = midnight
	for _, block in ipairs(blocks) do
		if block.finish > start then
			limit = math.min(limit, block.start)
		end
	end
	return limit
end

local function open_day(buf, path, events)
	if not editable(buf) then
		vim.notify("Today's note isn't editable.", vim.log.levels.WARN)
		return
	end
	local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
	local note_blocks, heading, last = time_blocks(lines)
	if not heading then
		vim.notify("Add a `## Time blocks` heading to today's note first.", vim.log.levels.INFO)
		return
	end

	local row = last
	while row > heading and lines[row]:match("^%s*$") do
		row = row - 1
	end

	local function insert_block(start, finish)
		if
			vim.api.nvim_get_current_buf() ~= buf
			or vim.api.nvim_buf_get_name(buf) ~= path
			or not editable(buf)
			or not vim.deep_equal(vim.api.nvim_buf_get_lines(buf, 0, -1, false), lines)
		then
			vim.notify("Today's note changed or can't be edited. Open the time picker again.", vim.log.levels.WARN)
			return
		end

		local entry = "- " .. clock_label(start) .. "–" .. clock_label(finish)
		local new_lines = { entry }
		if #note_blocks == 0 then
			table.insert(new_lines, 1, "")
		end
		local entry_row = row + #new_lines
		if row == last and last < #lines then
			new_lines[#new_lines + 1] = ""
		end
		vim.api.nvim_buf_set_lines(buf, row, row, false, new_lines)
		vim.api.nvim_win_set_cursor(0, { entry_row, #entry - 1 })
	end

	local blocks = vim.list_extend(vim.deepcopy(note_blocks), events or {})
	local date = vim.fs.basename(path):gsub("%.md$", "")
	local function choose(start, initial, override)
		local conflicts = override and note_blocks or blocks
		local choices = {}
		if start then
			local limit = end_limit(start, conflicts)
			if limit < start + step then
				choose(nil, start, override)
				return
			end
			for time = start + step, limit, step do
				choices[time] = true
			end
		else
			for time = 0, midnight - step, step do
				choices[time] = end_limit(time, conflicts) >= time + step
			end
		end

		local source = override and "Calendar override" or (events and "Apple Calendar" or "Note only")
		local stage = start and ("End for " .. clock_label(start)) or "Pick start"
		select_slot(date .. " · " .. source .. " · " .. stage, blocks, choices, initial, function(time)
			if start then
				insert_block(start, time)
			else
				choose(time, time + step, override)
			end
		end, events and function(time)
			choose(start, time, not override)
		end)
	end

	local now = os.date("*t")
	local current_time = now.hour * 60 + now.min
	choose(nil, math.floor(current_time / step) * step, false)
end

function M.pick(buf)
	local path = vim.api.nvim_buf_get_name(buf)
	require("notes_calendar").today(function(events, err)
		if vim.api.nvim_get_current_buf() ~= buf or vim.api.nvim_buf_get_name(buf) ~= path then
			return
		end
		if err then
			vim.notify(err, vim.log.levels.WARN)
		end
		open_day(buf, path, events)
	end)
end

return M
