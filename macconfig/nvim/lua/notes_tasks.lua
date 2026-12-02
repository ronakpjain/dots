local M = {}
local date_format = "%Y-%m-%d"
local date_pattern = "%d%d%d%d%-%d%d%-%d%d"
local due_suffix = "[ \t]+📅[ \t]+(" .. date_pattern .. ")[ \t]*$"
local parser_error = "Task commands need the Markdown parser. Run :TSInstall markdown."

local function parse_date(input)
	input = vim.trim(input):lower()
	if input == "today" then
		return os.date(date_format)
	elseif input == "tomorrow" then
		local day = os.date("*t")
		day.day, day.hour, day.min, day.sec, day.isdst = day.day + 1, 12, 0, 0, nil
		return os.date(date_format, os.time(day))
	end

	local year, month, day = input:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)$")
	if year and year ~= "0000" then
		year, month, day = tonumber(year), tonumber(month), tonumber(day)
		local time = os.time({ year = year, month = month, day = day, hour = 12 })
		local actual = time and os.date("*t", time)
		if actual and actual.year == year and actual.month == month and actual.day == day then
			return input
		end
	end
end

local function checkbox_query()
	local ok, query = pcall(
		vim.treesitter.query.parse,
		"markdown",
		"[ (task_list_marker_unchecked) (task_list_marker_checked) ] @checkbox"
	)
	if ok then
		return query
	end
end

local function checkboxes(query, source, first, last)
	local parser = type(source) == "number" and vim.treesitter.get_parser(source, "markdown")
		or vim.treesitter.get_string_parser(source, "markdown")
	return query:iter_captures(parser:parse()[1]:root(), source, first, last)
end

local function editable(buf)
	return vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].modifiable and not vim.bo[buf].readonly
end

function M.start()
	local buf = vim.api.nvim_get_current_buf()
	if not editable(buf) then
		vim.notify("Tasks.md isn't editable.", vim.log.levels.WARN)
		return
	end
	local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
	local row = #lines
	local checkbox = "- [ ] "
	if #lines == 1 and lines[1] == "" then
		vim.api.nvim_buf_set_lines(buf, 0, -1, false, { "# Tasks", "", "## Next", "", checkbox })
		row = 5
	else
		for i, line in ipairs(lines) do
			if line:match("^##[ \t]+Next[ \t]*$") then
				row = lines[i + 1] == "" and i + 1 or i
				break
			end
		end
		vim.api.nvim_buf_set_lines(buf, row, row, false, { checkbox })
		row = row + 1
	end
	vim.api.nvim_win_set_cursor(0, { row, 0 })
	vim.cmd.startinsert({ bang = true })
end

function M.set_due()
	local query = checkbox_query()
	if not query then
		vim.notify(parser_error, vim.log.levels.WARN)
		return
	end
	local buf = vim.api.nvim_get_current_buf()
	local path = vim.api.nvim_buf_get_name(buf)
	if not editable(buf) then
		vim.notify("This note isn't editable.", vim.log.levels.WARN)
		return
	end
	local row = vim.api.nvim_win_get_cursor(0)[1] - 1
	local line = vim.api.nvim_get_current_line()
	local due_start, _, old_date = line:find(due_suffix)
	local end_col = #line - #(line:match("[ \t]*$"))
	local from_col = due_start and due_start - 1 or end_col
	local _, marker = checkboxes(query, buf, row, row + 1)()
	local marker_end = marker and select(2, marker:end_())
	if not marker_end or not line:sub(marker_end + 1, from_col):find("%S") then
		vim.notify("Put the cursor on a checkbox task with text.", vim.log.levels.INFO)
		return
	end

	vim.ui.input({
		prompt = "Due date (today, tomorrow, YYYY-MM-DD; blank clears): ",
		default = old_date or "",
	}, function(input)
		if input == nil then
			return
		end
		local date = parse_date(input)
		if not date and vim.trim(input) ~= "" then
			vim.notify("Use today, tomorrow, or a valid date in YYYY-MM-DD format.", vim.log.levels.WARN)
			return
		end
		if date == old_date then
			return
		end
		if
			not editable(buf)
			or vim.api.nvim_buf_get_name(buf) ~= path
			or vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1] ~= line
		then
			vim.notify("The task changed. Run the due-date command again.", vim.log.levels.WARN)
			return
		end
		vim.api.nvim_buf_set_text(buf, row, from_col, row, end_col, { date and " 📅 " .. date or "" })
	end)
end

function M.scan(vault, markdown_args, exclude, on_result)
	if vim.fn.executable("rg") == 0 then
		on_result(nil, "Install ripgrep to look up open tasks across your notes.")
		return
	end
	local query = checkbox_query()
	if not query then
		on_result(nil, parser_error)
		return
	end
	-- Narrow the saved files first; the Markdown tree rules out checkboxes in examples.
	local command = vim.list_extend({ "rg", "--no-config", "--files-with-matches", "--null" }, markdown_args)
	vim.list_extend(command, { "--", [=[\[[ \t]\]]=], "." })
	local function on_scan(result)
		if result.code ~= 0 and result.code ~= 1 then
			on_result(nil, "Couldn't scan notes for tasks: " .. vim.trim(result.stderr or ""))
			return
		end

		local files = {}
		for _, name in ipairs(vim.split(result.stdout or "", "\0", { plain = true, trimempty = true })) do
			files[name:gsub("^%./", "")] = false
		end
		local prefix = vault .. "/"
		for _, buf in ipairs(vim.api.nvim_list_bufs()) do
			if vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].buftype == "" then
				local path = vim.api.nvim_buf_get_name(buf)
				if vim.startswith(path, prefix) and vim.endswith(path, ".md") then
					local name = path:sub(#prefix + 1)
					if not vim.startswith(name, "templates/") then
						files[name] = vim.bo[buf].modified and buf or false
					end
				end
			end
		end

		if exclude then
			files[exclude] = nil
		end

		local tasks = {}
		for name, buf in pairs(files) do
			local path = vim.fs.joinpath(vault, name)
			local ok, lines
			if buf then
				ok, lines = true, vim.api.nvim_buf_get_lines(buf, 0, -1, false)
			else
				ok, lines = pcall(vim.fn.readfile, path)
			end
			if ok then
				for _, node in checkboxes(query, buf or table.concat(lines, "\n") .. "\n") do
					if node:type() == "task_list_marker_unchecked" then
						local row = node:start()
						local _, col = node:end_()
						local text = lines[row + 1]:sub(col + 1)
						local due_start, _, date = text:find(due_suffix)
						text = vim.trim(text:sub(1, due_start and due_start - 1 or #text))
						if text ~= "" then
							tasks[#tasks + 1] =
								{ name = name, row = row + 1, text = text, date = date and parse_date(date) }
						end
					end
				end
			end
		end
		table.sort(tasks, function(a, b)
			if a.date ~= b.date then
				return a.date ~= nil and (b.date == nil or a.date < b.date)
			elseif a.name ~= b.name then
				return a.name < b.name
			end
			return a.row < b.row
		end)
		on_result(tasks)
	end
	vim.system(command, { cwd = vault }, vim.schedule_wrap(on_scan))
end

function M.select_open(vault, markdown_args, opts, on_choice)
	M.scan(vault, markdown_args, opts.exclude, function(tasks, err)
		if not tasks then
			vim.notify(err, vim.log.levels.WARN)
			return
		end
		if #tasks == 0 then
			vim.notify("No unchecked tasks.")
			return
		end

		local today = os.date(date_format)
		vim.ui.select(tasks, {
			prompt = opts.prompt,
			format_item = function(task)
				local status = "No due date"
				if task.date then
					local label = task.date < today and "Overdue" or task.date == today and "Today" or "Upcoming"
					status = label .. " " .. task.date
				end
				return ("%s · %s  (%s:%d)"):format(status, task.text, task.name, task.row)
			end,
		}, function(task)
			if task then
				on_choice(task)
			end
		end)
	end)
end

function M.pending(vault, markdown_args)
	M.select_open(vault, markdown_args, { prompt = "Open tasks (earliest due first)" }, function(task)
		vim.cmd.buffer(vim.fn.bufadd(vim.fs.joinpath(vault, task.name)))
		local row = math.min(task.row, vim.api.nvim_buf_line_count(0))
		vim.api.nvim_win_set_cursor(0, { row, 0 })
	end)
end

return M
