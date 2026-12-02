local M = {}
local vault = vim.fs.abspath(vim.env.NOTES_DIR or "~/notes")
vault = vim.uv.fs_realpath(vault) or vault
local markdown_args = { "--glob=*.md", "--glob=!/templates/**" }
local private_dir, private_file = 448, 384 -- 0700 and 0600 in octal.

local function edit(path)
	vim.cmd.edit(vim.fn.fnameescape(path))
end

local function create_note(path, lines)
	vim.fn.mkdir(vim.fs.dirname(path), "p", private_dir)
	-- A second Neovim instance must never overwrite a note that was just created.
	local fd, err, code = vim.uv.fs_open(path, "wx", private_file)
	if code == "EEXIST" then
		return
	end
	assert(fd, err)
	local content = table.concat(lines, "\n") .. "\n"
	local written, write_err = vim.uv.fs_write(fd, content, 0)
	local closed, close_err = vim.uv.fs_close(fd)
	if written ~= #content or not closed then
		vim.uv.fs_unlink(path)
		error(write_err or close_err or ("Could not write all of " .. path), 0)
	end
end

local function write_templated_note(path, template, fields)
	if not vim.uv.fs_stat(path) then
		local lines = vim.fn.readfile(vim.fs.joinpath(vault, "templates", template .. ".md"))
		for i, line in ipairs(lines) do
			lines[i] = line:gsub("{{(%a+)}}", fields)
		end
		create_note(path, lines)
	end
end

local function dated_path(kind, date)
	return vim.fs.joinpath(vault, kind, date .. ".md")
end

local function dated_note(kind, time)
	local date = os.date("%Y-%m-%d", time)
	local path = dated_path(kind, date)
	write_templated_note(path, kind, { date = date })
	edit(path)
end

local function create_topic(title)
	local path = vim.fs.joinpath(vault, "topics", title .. ".md")
	write_templated_note(path, "topic", { title = title })
	return path
end

local function capture()
	vim.ui.input({ prompt = "Capture to inbox: " }, function(text)
		text = vim.trim((text or ""):gsub("[\r\n]+", " "))
		if text == "" then
			return
		end
		local path = vim.fs.joinpath(vault, "Inbox.md")
		local buf = vim.fn.bufadd(path)
		if vim.bo[buf].modified then
			vim.notify("Save Inbox.md before capturing; it has unsaved edits.", vim.log.levels.WARN)
			return
		end
		if not vim.uv.fs_stat(path) then
			create_note(path, { "# Inbox" })
		end
		-- Append to disk so separate Neovim instances can capture without replacing the inbox.
		assert(vim.fn.writefile({ "", "- " .. text }, path, "a") == 0, "Could not append to Inbox.md")
		if vim.api.nvim_buf_is_loaded(buf) then
			vim.cmd.checktime({ args = { tostring(buf) } })
		end
		vim.notify("Captured in Inbox.md")
	end)
end

local function ask_title(prompt, on_title)
	vim.ui.input({ prompt = prompt .. ": " }, function(title)
		title = vim.trim(title or "")
		if title == "" then
			return
		end
		if title:match("^%.") or title:find("[/\\:%c]") or #title > 240 then
			vim.notify("Use a title under 241 bytes with no leading dot, slash, or colon.", vim.log.levels.WARN)
			return
		end
		on_title(title)
	end)
end

local function is_note(path)
	return vim.startswith(path, vault .. "/") and vim.endswith(path, ".md")
end

local function current_note()
	local path = vim.api.nvim_buf_get_name(0)
	if not is_note(path) then
		vim.notify("Open a Markdown note in your vault first.", vim.log.levels.WARN)
		return
	end
	return path
end

local function markdown_link(label, path)
	label = label:gsub("[\\%[%]]", "\\%0")
	path = vim.uri_encode(path, "rfc3986"):gsub("%(", "%%28"):gsub("%)", "%%29")
	return "[" .. label .. "](" .. path .. ")"
end

local function find_notes(opts)
	opts.cwd = vault
	opts.hidden = false
	opts.find_command = vim.list_extend(opts.find_command or { "rg", "--files" }, markdown_args)
	require("telescope.builtin").find_files(opts)
end

local function insert_link(new_topic)
	local source = current_note()
	if not source then
		return
	end
	local win, buf = vim.api.nvim_get_current_win(), vim.api.nvim_get_current_buf()
	local cursor = vim.api.nvim_win_get_cursor(win)
	local line = vim.api.nvim_get_current_line()
	local change = vim.fn.changenr() -- Saving can advance changedtick without changing the text.
	local function link_target(choice)
		if
			not vim.api.nvim_win_is_valid(win)
			or vim.api.nvim_win_get_buf(win) ~= buf
			or vim.api.nvim_buf_get_name(buf) ~= source
			or not vim.bo[buf].modifiable
			or vim.bo[buf].readonly
			or vim.api.nvim_buf_call(buf, vim.fn.changenr) ~= change
			or vim.api.nvim_buf_get_lines(buf, cursor[1] - 1, cursor[1], false)[1] ~= line
		then
			vim.notify("The source note changed or can't be edited. Run the link command again.", vim.log.levels.WARN)
			return
		end

		local target = new_topic and create_topic(choice) or vim.fs.joinpath(vault, choice)
		if vim.fn.filereadable(target) == 0 then
			vim.notify("Couldn't read the target note: " .. target, vim.log.levels.WARN)
			return
		end
		local target_buf = vim.fn.bufnr(target)
		local first_line
		if target_buf ~= -1 and vim.api.nvim_buf_is_loaded(target_buf) then
			first_line = vim.api.nvim_buf_get_lines(target_buf, 0, 1, false)[1]
		else
			first_line = vim.fn.readfile(target, "", 1)[1]
		end
		local label = (first_line or ""):match("^#%s+(.+)$") or vim.fs.basename(target):gsub("%.md$", "")

		local dir, prefix = vim.fs.dirname(source), ""
		local relative = vim.fs.relpath(dir, target)
		while not relative do
			dir, prefix = vim.fs.dirname(dir), prefix .. "../"
			relative = vim.fs.relpath(dir, target)
		end
		vim.api.nvim_win_call(win, function()
			vim.api.nvim_win_set_cursor(win, cursor)
			vim.api.nvim_put({ markdown_link(label, prefix .. relative) }, "c", true, true)
		end)
	end

	if new_topic then
		ask_title("Topic to link", link_target)
		return
	end
	find_notes({
		prompt_title = "Link to a note",
		attach_mappings = function(prompt_buf)
			local telescope_actions = require("telescope.actions")
			telescope_actions.select_default:replace(function()
				local entry = require("telescope.actions.state").get_selected_entry()
				telescope_actions.close(prompt_buf)
				if entry then
					link_target(entry.value)
				end
			end)
			return true
		end,
	})
end

local function backlinks()
	local source = current_note()
	if not source then
		return
	end
	local buf = vim.api.nvim_get_current_buf()
	local client = vim.lsp.get_clients({ bufnr = buf, name = "marksman" })[1]
	if not client or not client.initialized then
		vim.notify("Marksman is not ready for this note yet.", vim.log.levels.INFO)
		return
	end

	local title_row
	for i, line in ipairs(vim.api.nvim_buf_get_lines(buf, 0, -1, false)) do
		if line:match("^#%s+%S") then
			title_row = i - 1
			break
		end
	end
	if not title_row then
		vim.notify("Add a level-one heading (# Title) to look up this note's backlinks.", vim.log.levels.INFO)
		return
	end

	client:request("textDocument/references", {
		textDocument = vim.lsp.util.make_text_document_params(buf),
		position = { line = title_row, character = 0 },
		context = { includeDeclaration = false },
	}, function(err, locations)
		if vim.api.nvim_get_current_buf() ~= buf then
			return
		end
		if err then
			vim.notify(err.message, vim.log.levels.WARN)
			return
		end
		local inbound = vim.tbl_filter(function(location)
			local path = vim.uri_to_fname(location.uri)
			return path ~= source and not vim.startswith(path, vault .. "/templates/")
		end, locations or {})
		if #inbound == 0 then
			vim.notify("No other notes link here yet.", vim.log.levels.INFO)
			return
		end

		local items = vim.lsp.util.locations_to_items(inbound, client.offset_encoding)
		vim.ui.select(items, {
			prompt = "Backlinks",
			format_item = function(item)
				local file = vim.fs.relpath(vault, item.filename) or item.filename
				return ("%s:%d  %s"):format(file, item.lnum, vim.trim(item.text))
			end,
		}, function(item)
			if item then
				vim.lsp.util.show_document(item.user_data, client.offset_encoding, { focus = true })
			end
		end)
	end, buf)
end

local function open_tasks()
	vim.cmd.buffer(vim.fn.bufadd(vim.fs.joinpath(vault, "Tasks.md")))
end

local function today_path()
	return dated_path("daily", os.date("%Y-%m-%d"))
end

local function week_start()
	local monday = os.date("*t")
	monday.day = monday.day - (monday.wday + 5) % 7
	monday.hour, monday.min, monday.sec, monday.isdst = 12, 0, 0, nil
	return os.time(monday)
end

function M.review_summary(on_result)
	require("notes_review").collect(
		vault,
		markdown_args,
		today_path(),
		dated_path("weekly", os.date("%Y-%m-%d", week_start())),
		on_result
	)
end

local function today_note()
	local path = today_path()
	if vim.api.nvim_buf_get_name(0) == path then
		return path
	end
	vim.notify("Open today's note with :Notes today first.", vim.log.levels.INFO)
end

local function copy_pick(text)
	local clipboard = vim.opt.clipboard:get()
	local register = vim.tbl_contains(clipboard, "unnamedplus") and "+"
		or vim.tbl_contains(clipboard, "unnamed") and "*"
		or '"'
	vim.fn.setreg(register, text, "v")
	vim.notify("Ready to paste with p.")
end

local actions = {
	home = function()
		edit(vim.fs.joinpath(vault, "Home.md"))
	end,
	today = function()
		dated_note("daily", os.time())
	end,
	["pick-task"] = function()
		local path = today_note()
		if path then
			require("notes_tasks").select_open(vault, markdown_args, {
				prompt = "Pick a task for today's priorities",
				exclude = vim.fs.relpath(vault, path),
			}, function(task)
				copy_pick(markdown_link(task.text, "../" .. task.name))
			end)
		end
	end,
	["pick-time"] = function()
		if today_note() then
			require("notes_time").pick(vim.api.nvim_get_current_buf())
		end
	end,
	week = function()
		dated_note("weekly", week_start())
	end,
	review = function()
		M.review_summary(function(summary)
			if summary.error or summary.task_error then
				vim.notify(summary.error or summary.task_error, vim.log.levels.WARN)
			end
			if #summary.reminders == 0 then
				if not summary.error and not summary.task_error then
					vim.notify("Notes: you're caught up.")
				end
				return
			end
			vim.ui.select(summary.reminders, {
				prompt = "Notes: what needs attention?",
				format_item = function(reminder)
					return reminder.label
				end,
			}, function(reminder)
				if reminder then
					M.run(reminder.action)
				end
			end)
		end)
	end,
	suggest = function()
		M.review_summary(function(summary)
			require("notes_suggest").run(vault, summary)
		end)
	end,
	inbox = function()
		edit(vim.fs.joinpath(vault, "Inbox.md"))
	end,
	tasks = open_tasks,
	task = function()
		open_tasks()
		require("notes_tasks").start()
	end,
	due = function()
		if current_note() then
			require("notes_tasks").set_due()
		end
	end,
	capture = capture,
	new = function()
		ask_title("Note title", function(title)
			local path = vim.fs.joinpath(vault, "reference", title .. ".md")
			create_note(path, { "# " .. title, "" })
			edit(path)
		end)
	end,
	topic = function()
		ask_title("Topic title", function(title)
			edit(create_topic(title))
		end)
	end,
	link = function()
		insert_link(false)
	end,
	["link-new"] = function()
		insert_link(true)
	end,
	backlinks = backlinks,
	clean = function(range)
		if current_note() then
			require("notes_cleanup").run(vault, range)
		end
	end,
	model = function()
		require("notes_cleanup").pick_model(vault)
	end,
	files = function()
		find_notes({ prompt_title = "Note files" })
	end,
	recent = function()
		find_notes({
			prompt_title = "Recently edited notes",
			find_command = { "rg", "--files", "--sortr", "modified" },
		})
	end,
	search = function()
		require("telescope.builtin").live_grep({
			cwd = vault,
			additional_args = markdown_args,
			prompt_title = "Search notes",
		})
	end,
	pending = function()
		require("notes_tasks").pending(vault, markdown_args)
	end,
}

function M.run(action, range)
	action = (not action or action == "") and "today" or action
	local run = actions[action]
	if not run then
		error("Unknown notes action: " .. action .. " (try `:Notes home`)", 0)
	end
	if vim.fn.isdirectory(vault) == 0 then
		error("Notes vault not found: " .. vault, 0)
	end
	if range and action ~= "clean" then
		error("Only :Notes clean accepts a line range.", 0)
	end
	run(range)
end

function M.setup()
	local names = vim.tbl_keys(actions)
	table.sort(names)
	vim.api.nvim_create_user_command("Notes", function(opts)
		M.run(opts.args, opts.range > 0 and opts or nil)
	end, {
		nargs = "?",
		range = true,
		desc = "Open today's note or run a notes action",
		complete = function(lead)
			return vim.tbl_filter(function(name)
				return vim.startswith(name, lead)
			end, names)
		end,
	})

	local keys = {
		h = "home",
		d = "today",
		P = "pick-task",
		k = "pick-time",
		w = "week",
		R = "review",
		S = "suggest",
		i = "inbox",
		t = "tasks",
		T = "task",
		D = "due",
		c = "capture",
		n = "new",
		o = "topic",
		l = "link",
		L = "link-new",
		b = "backlinks",
		a = "clean",
		m = "model",
		f = "files",
		r = "recent",
		s = "search",
		p = "pending",
	}
	for key, action in pairs(keys) do
		vim.keymap.set("n", "<leader>n" .. key, "<Cmd>Notes " .. action .. "<CR>", { desc = "Notes: " .. action })
	end
	vim.keymap.set(
		"x",
		"<leader>na",
		":Notes clean<CR>",
		{ silent = true, desc = "Notes: Clean selected lines with Pi" }
	)

	local group = vim.api.nvim_create_augroup("PersonalNotes", { clear = true })
	vim.api.nvim_create_autocmd("FocusGained", {
		group = group,
		callback = function()
			local inbox = vim.fn.bufnr(vim.fs.joinpath(vault, "Inbox.md"))
			if inbox > 0 and vim.api.nvim_buf_is_loaded(inbox) then
				vim.cmd.checktime(inbox)
			end
		end,
	})
	vim.api.nvim_create_autocmd({ "BufReadPre", "BufNewFile" }, {
		group = group,
		pattern = "*.md",
		callback = function(args)
			if is_note(vim.api.nvim_buf_get_name(args.buf)) then
				vim.bo[args.buf].undofile = true
			end
		end,
	})
	vim.api.nvim_create_autocmd("BufWinEnter", {
		group = group,
		pattern = "*.md",
		callback = function(args)
			if is_note(vim.api.nvim_buf_get_name(args.buf)) then
				vim.opt_local.wrap = true
				vim.opt_local.linebreak = true
			end
		end,
	})
end

return M
