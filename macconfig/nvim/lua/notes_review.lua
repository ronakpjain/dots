local M = {}

local function read_note(path)
	local buf = vim.fn.bufnr(path)
	if buf > 0 and vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].modified then
		return vim.api.nvim_buf_get_lines(buf, 0, -1, false)
	end
	if vim.fn.filereadable(path) == 1 then
		local ok, lines = pcall(vim.fn.readfile, path)
		if ok then
			return lines
		end
	end
end

local function weekly_outcomes_empty(lines)
	local in_outcomes = false
	for _, line in ipairs(lines) do
		if line:match("^##%s+Outcomes to protect time for%s*$") then
			in_outcomes = true
		elseif in_outcomes then
			if line:match("^##?%s") then
				break
			end
			if line:match("^%s*%d+[.)]%s+%S") or line:match("^%s*[-*+]%s+%S") then
				return false
			end
		end
	end
	return in_outcomes
end

local function count_items(count, singular, plural)
	return ("%d %s"):format(count, count == 1 and singular or plural)
end

function M.collect(vault, markdown_args, today_path, week_path, on_result)
	local summary = { date = vim.fs.basename(today_path):gsub("%.md$", ""), reminders = {} }
	if vim.fn.isdirectory(vault) == 0 then
		summary.error = "Notes vault unavailable"
		on_result(summary)
		return
	end

	local function remind(label, action)
		summary.reminders[#summary.reminders + 1] = { label = label, action = action }
	end

	local daily = read_note(today_path)
	local weekly = read_note(week_path)
	local inbox = read_note(vim.fs.joinpath(vault, "Inbox.md")) or {}
	local inbox_count = 0
	for _, line in ipairs(inbox) do
		if line:match("^[-*+]%s+%S") and not line:match("^[-*+]%s+%[[xX]%]") then
			inbox_count = inbox_count + 1
		end
	end

	require("notes_tasks").scan(vault, markdown_args, nil, function(tasks, err)
		summary.tasks = tasks or {}
		summary.task_error = err
		local overdue, due_today = 0, 0
		for _, task in ipairs(summary.tasks) do
			if task.date and task.date < summary.date then
				overdue = overdue + 1
			elseif task.date == summary.date then
				due_today = due_today + 1
			end
		end
		if overdue > 0 then
			remind(count_items(overdue, "overdue task", "overdue tasks"), "pending")
		end
		if due_today > 0 then
			remind(count_items(due_today, "task due today", "tasks due today"), "pending")
		end
		if not daily then
			remind("Start today's note", "today")
		else
			for _, line in ipairs(daily) do
				summary.must_do = line:match("^%s*[-*+]%s+%*%*Must do:%*%*%s*(%S.*)$")
				if summary.must_do then
					break
				end
			end
			if not summary.must_do then
				remind("Choose today's must-do", "today")
			end
			if not require("notes_time").has_blocks(daily) then
				remind("Block time in today's note", "today")
			end
		end
		if inbox_count > 0 then
			remind(count_items(inbox_count, "inbox item to triage", "inbox items to triage"), "inbox")
		end
		if not weekly then
			remind("Start this week's review", "week")
		elseif weekly_outcomes_empty(weekly) then
			remind("Set this week's outcomes", "week")
		end
		on_result(summary)
	end)
end

return M
