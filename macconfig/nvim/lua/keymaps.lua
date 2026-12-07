local M = {}

vim.g.mapleader = " "
vim.g.maplocalleader = " "

local function dashboard_button(key, icon, label, command)
	return require("alpha.themes.dashboard").button(key, icon .. "  " .. label, command, {
		noremap = true,
		silent = true,
		nowait = true,
		desc = "Dashboard: " .. label,
	})
end

function M.dashboard_buttons()
	return {
		dashboard_button("e", "", "New file", "<Cmd>ene<CR>"),
		dashboard_button("SPC f f", "󰈞", "Find file"),
		dashboard_button("SPC f g", "󰊄", "Live grep"),
		dashboard_button("SPC ?", "󰌌", "Keymap reference"),
		dashboard_button("g", "", "Git", "<Cmd>Neogit<CR>"),
		dashboard_button("u", "", "Update plugins", "<Cmd>lua vim.pack.update()<CR>"),
		dashboard_button("q", "󰅚", "Quit", "<Cmd>qa<CR>"),
	}
end

M.render_html_key = "<CR>"

function M.dap_bottom_buffer(buf, next_pane, previous_pane)
	vim.keymap.set("n", "<Tab>", next_pane, {
		buffer = buf,
		nowait = true,
		silent = true,
		desc = "Debug: Next bottom pane",
	})
	vim.keymap.set("n", "<S-Tab>", previous_pane, {
		buffer = buf,
		nowait = true,
		silent = true,
		desc = "Debug: Previous bottom pane",
	})
end

local completion_descriptions = {}

function M.completion_mappings(cmp)
	local mappings = {}
	local function bind(key, description, mapping)
		mappings[key] = mapping
		for mode in pairs(mapping) do
			completion_descriptions[mode .. vim.keycode(key)] = "Completion: " .. description
		end
	end

	bind("<C-b>", "Scroll documentation up", cmp.mapping(cmp.mapping.scroll_docs(-4), { "i", "c" }))
	bind("<C-f>", "Scroll documentation down", cmp.mapping(cmp.mapping.scroll_docs(4), { "i", "c" }))
	bind("<C-Space>", "Open completion menu", cmp.mapping(cmp.mapping.complete(), { "i", "c" }))
	bind(
		"<C-e>",
		"Dismiss completion menu",
		cmp.mapping({
			i = cmp.mapping.abort(),
			c = cmp.mapping.close(),
		})
	)
	bind("<CR>", "Confirm selected item", cmp.mapping(cmp.mapping.confirm({ select = false })))
	bind(
		"<Tab>",
		"Next item or expand/jump in snippet",
		cmp.mapping(function(fallback)
			if cmp.visible() then
				cmp.select_next_item()
			elseif require("luasnip").expand_or_jumpable() then
				require("luasnip").expand_or_jump()
			else
				fallback()
			end
		end, { "i", "s" })
	)
	bind(
		"<S-Tab>",
		"Previous item or jump back in snippet",
		cmp.mapping(function(fallback)
			if cmp.visible() then
				cmp.select_prev_item()
			elseif require("luasnip").jumpable(-1) then
				require("luasnip").jump(-1)
			else
				fallback()
			end
		end, { "i", "s" })
	)
	return mappings
end

function M.notes_cleanup_preview(buf, discard, apply)
	vim.keymap.set("n", "q", discard, { buffer = buf, desc = "Notes: Discard Pi proposal" })
	vim.keymap.set("n", "<CR>", apply, { buffer = buf, desc = "Notes: Apply Pi proposal" })
end

local function show_keymaps()
	local actions = require("telescope.actions")
	local action_state = require("telescope.actions.state")
	local finders = require("telescope.finders")
	local source_win = vim.api.nvim_get_current_win()
	local source_buf = vim.api.nvim_get_current_buf()
	local section_order = { "Telescope", "Git", "Debug", "LSP", "Completion", "Other" }
	local section_icons = {
		All = "󰌌",
		Telescope = "",
		Git = "",
		Debug = "",
		LSP = "󰘦",
		Completion = "",
		Other = "",
	}
	local sections = { All = {} }
	for _, name in ipairs(section_order) do
		sections[name] = {}
	end
	local section_by_prefix = {
		Telescope = "Telescope",
		Git = "Git",
		GitHub = "Git",
		Debug = "Debug",
		Cortex = "Debug",
		LSP = "LSP",
		Completion = "Completion",
	}
	local modes = {
		[" "] = "N/V/O",
		["!"] = "Insert/Cmd",
		n = "Normal",
		v = "Visual/Select",
		x = "Visual",
		s = "Select",
		o = "Operator",
		i = "Insert",
		c = "Command",
		t = "Terminal",
		l = "Language",
	}
	local display = require("telescope.pickers.entry_display").create({
		separator = "  ",
		items = {
			{ width = 2 },
			{ width = { 0.28, max = 20 } },
			{ width = { 0.24, max = 14 } },
			{ remaining = true },
		},
	})
	local function add_mapping(mapping)
		local key = vim.fn.keytrans(mapping.lhsraw):gsub("^<Space>(.+)", "Space %1")
		local mode = modes[mapping.mode] or mapping.mode
		local local_mapping = mapping.buffer ~= 0
		local scope = local_mapping and " · local" or ""
		local description = mapping.desc
		-- nvim-cmp installs its own mappings with a shared description.
		if description == "cmp.utils.keymap.set_map" then
			description = completion_descriptions[mapping.mode .. vim.keycode(mapping.lhs)] or "Completion key"
		end
		description = vim.fn.strtrans(description or (mapping.callback and "Lua mapping" or mapping.rhs) or "")
		description = description:gsub("^telescope|", "")
		local section = section_by_prefix[description:match("^%w+")] or "Other"
		if vim.startswith(description, "vim.lsp.") then
			section = "LSP"
		end
		table.insert(sections[section], {
			value = mapping,
			section = section,
			ordinal = table.concat({ key, mode .. scope, description, mapping.lhs, section }, " "),
			display = function()
				return display({
					{ local_mapping and "●" or "", "Type" },
					{ key, "Special" },
					{ mode, "Comment" },
					description,
				})
			end,
		})
	end

	local seen = {}
	for _, mode in ipairs({ "n", "x", "s", "o", "i", "c", "t", "l" }) do
		for _, mapping in ipairs(vim.list_extend(vim.api.nvim_get_keymap(mode), vim.api.nvim_buf_get_keymap(0, mode))) do
			local identity = table.concat({ mapping.buffer, mapping.mode, mapping.lhsraw }, ":")
			if not seen[identity] and not mapping.lhs:find("<Plug>", 1, true) then
				seen[identity] = true
				add_mapping(mapping)
			end
		end
	end

	local tabs = { "All" }
	for _, name in ipairs(section_order) do
		local entries = sections[name]
		if #entries > 0 then
			table.sort(entries, function(a, b)
				return a.ordinal:lower() < b.ordinal:lower()
			end)
			vim.list_extend(sections.All, entries)
			table.insert(tabs, name)
		end
	end
	local tab = 1
	local function section_label(name)
		return vim.g.have_nerd_font and (section_icons[name] .. " " .. name) or name
	end
	local function prompt_title()
		return " Keymaps: " .. tabs[tab] .. "  ·  Enter: run  ·  Tab: section  ·  ● Buffer-local "
	end
	local function tabs_title()
		local labels = vim.tbl_map(section_label, tabs)
		labels[tab] = "[" .. labels[tab] .. "]"
		return " " .. table.concat(labels, "  ") .. " "
	end
	local function finder()
		return finders.new_table({
			results = sections[tabs[tab]],
			entry_maker = function(entry)
				return entry
			end,
		})
	end
	local function run_mapping(prompt_buf)
		local current = action_state.get_current_picker(prompt_buf)
		local entry = current:get_selection()
		if not entry or not current.manager or current.manager:num_results() == 0 then
			return
		end
		if tabs[tab] ~= "All" and tabs[tab] ~= entry.section then
			return
		end

		local mapping = entry.value
		local mode = ({ [" "] = "n", ["!"] = "i" })[mapping.mode] or mapping.mode
		local prefix = ({ n = "", i = "i", c = ":", t = "i" })[mode]
		if not prefix then
			vim.notify("Use this mapping directly in " .. modes[mapping.mode] .. " mode.", vim.log.levels.WARN)
			return
		end
		if not vim.api.nvim_win_is_valid(source_win) or vim.api.nvim_win_get_buf(source_win) ~= source_buf then
			vim.notify("The source buffer is no longer open in its original window.", vim.log.levels.WARN)
			return
		end
		if mode == "t" and vim.bo[source_buf].buftype ~= "terminal" then
			vim.notify("This mapping needs a terminal buffer.", vim.log.levels.WARN)
			return
		end

		actions.close(prompt_buf)
		vim.schedule(function()
			if vim.api.nvim_get_current_win() ~= source_win or vim.api.nvim_get_current_buf() ~= source_buf then
				return
			end
			local active = vim.fn.maparg(mapping.lhs, mode, false, true)
			if
				active.buffer ~= (mapping.buffer ~= 0 and 1 or 0)
				or active.mode ~= mapping.mode
				or active.rhs ~= mapping.rhs
				or active.callback ~= mapping.callback
			then
				vim.notify("This mapping is no longer active in the source buffer.", vim.log.levels.WARN)
				return
			end
			local current_mode = vim.fn.mode(1)
			if current_mode ~= mode and current_mode ~= "n" and current_mode ~= "nt" then
				vim.notify("Cannot run this mapping from the current mode.", vim.log.levels.WARN)
				return
			end
			-- Feed the actual key sequence so remaps, expressions, and callbacks behave normally.
			vim.api.nvim_feedkeys(mapping.lhsraw, "mit", false)
			if current_mode ~= mode and prefix ~= "" then
				vim.api.nvim_feedkeys(prefix, "in", false)
			end
		end)
	end

	local opts = require("telescope.themes").get_dropdown({
		prompt_title = prompt_title(),
		results_title = tabs_title(),
		prompt_prefix = vim.g.have_nerd_font and "   Search: " or " Search: ",
		selection_caret = "▸ ",
		layout_config = {
			width = function(_, columns)
				return math.min(108, math.floor(columns * 0.94))
			end,
			height = function(_, _, lines)
				return math.min(28, math.floor(lines * 0.78))
			end,
		},
	})
	local picker = require("telescope.pickers").new(opts, {
		finder = finder(),
		sorter = require("telescope.config").values.generic_sorter(opts),
		attach_mappings = function(prompt_buf, map)
			local function switch_section(offset)
				tab = (tab - 1 + offset) % #tabs + 1
				local current = action_state.get_current_picker(prompt_buf)
				current.prompt_title = prompt_title()
				current.layout.prompt.border:change_title(current.prompt_title)
				current.results_title = tabs_title()
				current.layout.results.border:change_title(current.results_title)
				current:refresh(finder())
			end
			actions.select_default:replace(run_mapping)
			map({ "i", "n" }, "<CR>", actions.select_default, { desc = "Run selected keymap" })
			map({ "i", "n" }, "<Esc>", actions.close, { desc = "Close keymap reference" })
			map({ "i", "n" }, "<Tab>", function()
				switch_section(1)
			end, { desc = "Next keymap section" })
			map({ "i", "n" }, "<S-Tab>", function()
				switch_section(-1)
			end, { desc = "Previous keymap section" })
			return true
		end,
	})
	picker:find()
end

function M.setup()
	vim.api.nvim_create_user_command("Keymaps", show_keymaps, { desc = "Search the keymap reference" })
	vim.keymap.set("n", "<leader>?", "<Cmd>Keymaps<CR>", { desc = "Search the keymap reference" })

	-- Telescope keymaps
	vim.keymap.set("n", "<leader>ff", function()
		require("telescope.builtin").find_files()
	end, { desc = "Telescope find files" })
	vim.keymap.set("n", "<leader>fg", function()
		require("telescope.builtin").live_grep()
	end, { desc = "Telescope live grep" })
	vim.keymap.set("n", "<leader>fb", function()
		require("telescope.builtin").buffers()
	end, { desc = "Telescope buffers" })
	vim.keymap.set("n", "<leader>fh", function()
		require("telescope.builtin").help_tags()
	end, { desc = "Telescope help tags" })

	-- Oil keymap
	vim.keymap.set("n", "<leader>fo", vim.cmd.Oil, { desc = "Open Oil file manager" })

	-- Alpha keymap
	vim.keymap.set("n", "<leader>fa", vim.cmd.Alpha, { desc = "Open Alpha dashboard" })

	-- Go back to previous file
	vim.keymap.set("n", "<leader>gb", "<Cmd>e#<CR>", { desc = "Go to previous buffer" })

	-- Git: Neogit
	vim.keymap.set("n", "<leader>gg", "<Cmd>Neogit<CR>", { desc = "Git: Neogit status" })

	-- Git: diffs.nvim unified (default) / stacked / split views in a new tab
	vim.keymap.set("n", "<leader>gd", "<Cmd>DiffTab<CR>", { desc = "Git: Unified diff in new tab" })
	vim.keymap.set("n", "<leader>gD", "<Cmd>vertical Diff<CR>", { desc = "Git: Unified diff (vertical split)" })
	vim.keymap.set("n", "<leader>gs", "<Cmd>DiffTab ++layout=stacked<CR>", { desc = "Git: Stacked diff in new tab" })
	vim.keymap.set("n", "<leader>gS", "<Cmd>DiffTab ++layout=split<CR>", { desc = "Git: Split diff in new tab" })
	vim.keymap.set("n", "<leader>gr", "<Cmd>DiffTab review<CR>", { desc = "Git: Repo review diff in new tab" })

	-- Git: guh.nvim (GitHub)
	vim.keymap.set("n", "<leader>gh", "<Cmd>Guh<CR>", { desc = "GitHub: Guh status" })
	vim.keymap.set("n", "<leader>gH", "<Cmd>Guh .<CR>", { desc = "GitHub: Guh at cursor" })

	-- DAP: Basic controls
	vim.keymap.set("n", "<leader>bp", function()
		require("dap").toggle_breakpoint()
	end, { desc = "Debug: Toggle breakpoint" })
	vim.keymap.set("n", "<leader>bc", function()
		require("cortex").debug_start()
	end, { desc = "Debug: Start/continue selected target" })
	vim.keymap.set("n", "<leader>bd", function()
		require("cortex").debug_select()
	end, { desc = "Debug: Select and remember target" })
	vim.keymap.set("n", "<leader>ba", function()
		require("dap").pause()
	end, { desc = "Debug: Pause" })
	vim.keymap.set("n", "<leader>br", function()
		require("dap").restart()
	end, { desc = "Debug: Restart" })
	vim.keymap.set("n", "<leader>bt", function()
		require("dap").terminate()
	end, { desc = "Debug: Terminate" })
	vim.keymap.set("n", "<leader>bb", function()
		require("dap").set_breakpoint(vim.fn.input("Breakpoint condition: "))
	end, { desc = "Debug: Set conditional breakpoint" })

	-- DAP: Stepping
	vim.keymap.set("n", "<leader>bs", function()
		require("dap").step_over()
	end, { desc = "Debug: Step over" })
	vim.keymap.set("n", "<leader>bi", function()
		require("dap").step_into()
	end, { desc = "Debug: Step into" })
	vim.keymap.set("n", "<leader>bo", function()
		require("dap").step_out()
	end, { desc = "Debug: Step out" })
	vim.keymap.set("n", "<leader>bx", function()
		require("dap").run_to_cursor()
	end, { desc = "Debug: Run to cursor" })

	-- DAP: REPL
	vim.keymap.set("n", "<leader>brl", "<Cmd>CortexDebugBottomREPL<CR>", { desc = "Debug: Show REPL" })
	vim.keymap.set("n", "<leader>brq", function()
		require("dap").repl.close()
	end, { desc = "Debug: Close REPL" })

	-- DAP: UI toggle
	vim.keymap.set("n", "<leader>bu", function()
		require("dapui").toggle()
	end, { desc = "Debug: Toggle UI" })

	-- DAP: Bottom panes
	vim.keymap.set("n", "<leader>bn", "<Cmd>CortexDebugBottomNext<CR>", { desc = "Debug: Next bottom pane" })
	vim.keymap.set("n", "<leader>bN", "<Cmd>CortexDebugBottomPrevious<CR>", { desc = "Debug: Previous bottom pane" })
	for index, pane in ipairs({ "RTOS", "REPL", "Console" }) do
		vim.keymap.set("n", "<leader>b" .. index, "<Cmd>CortexDebugBottom" .. pane .. "<CR>", {
			desc = "Debug: Show " .. pane,
		})
	end

	-- Let clicks focus DAP UI panes alongside Cortex's element-specific actions.
	vim.api.nvim_create_autocmd("FileType", {
		group = vim.api.nvim_create_augroup("CortexDapUiMouse", { clear = true }),
		pattern = { "dapui_*", "dap-repl" },
		callback = function(args)
			vim.keymap.set("n", "<LeftMouse>", function()
				local position = vim.fn.getmousepos()
				local winid = tonumber(position.winid)
				if winid and winid > 0 and vim.api.nvim_win_is_valid(winid) then
					vim.api.nvim_set_current_win(winid)
					local line = tonumber(position.line)
					if line and line > 0 then
						pcall(
							vim.api.nvim_win_set_cursor,
							winid,
							{ line, math.max(0, (tonumber(position.column) or 1) - 1) }
						)
					end
				end
			end, { buffer = args.buf, nowait = true, silent = true, desc = "Debug: Focus pane under mouse" })
		end,
	})

	-- Cortex auxiliary views
	vim.keymap.set("n", "<leader>cw", "<Cmd>CortexDebugWatch<CR>", { desc = "Cortex: Toggle live watch" })
	vim.keymap.set("n", "<leader>cr", "<Cmd>CortexDebugBottomRTOS<CR>", { desc = "Cortex: Show FreeRTOS tasks" })
	vim.keymap.set("n", "<leader>cs", "<Cmd>CortexDebugCallStack<CR>", { desc = "Cortex: Toggle call stack" })
	vim.keymap.set("n", "<leader>cp", "<Cmd>CortexDebugPeripheral<CR>", { desc = "Cortex: Toggle peripherals" })

	-- Dropbar
	vim.keymap.set("n", "<leader>;", function()
		require("dropbar.api").pick()
	end, { desc = "Dropbar: Pick symbols in winbar" })
	vim.keymap.set("n", "[;", function()
		require("dropbar.api").goto_context_start()
	end, { desc = "Dropbar: Go to start of current context" })
	vim.keymap.set("n", "];", function()
		require("dropbar.api").select_next_context()
	end, { desc = "Dropbar: Select next context" })

	-- LSP
	local function markdown_target()
		local line = vim.api.nvim_get_current_line()
		local cursor = vim.api.nvim_win_get_cursor(0)[2] + 1
		local init = 1
		while true do
			local start, finish, _, destination = line:find("%[([^%]]*)%]%(([^%)]+)%)", init)
			if not start then
				return nil
			end
			if cursor >= start and cursor <= finish then
				destination = destination:gsub("^<", ""):gsub(">$", "")
				destination = destination:gsub("%%(%x%x)", function(hex)
					return string.char(tonumber(hex, 16))
				end)
				if destination:match("^%a[%w+.-]*:") then
					return destination
				end
				destination = destination:gsub("#.*$", "")
				return vim.fs.normalize(vim.fs.joinpath(vim.fs.dirname(vim.api.nvim_buf_get_name(0)), destination))
			end
			init = finish + 1
		end
	end

	vim.keymap.set("n", "gd", function()
		local before = vim.api.nvim_buf_get_name(0)
		vim.lsp.buf.definition()
		if vim.bo.filetype:match("^markdown") then
			vim.defer_fn(function()
				if vim.api.nvim_buf_get_name(0) == before then
					local target = markdown_target()
					if target then
						vim.ui.open(target)
					end
				end
			end, 200)
		end
	end, { desc = "LSP: Go to definition" })

	-- markdown-plus.nvim installs a buffer-local `gd` mapping for following links.
	-- Marksman provides the same functionality, so remove only markdown-plus's
	-- conflicting default and let the global LSP mapping above apply.
	vim.api.nvim_create_autocmd("FileType", {
		pattern = { "markdown", "markdown.mdx" },
		callback = function(args)
			vim.api.nvim_buf_call(args.buf, function()
				local mapping = vim.fn.maparg("gd", "n", false, true)
				if mapping.buffer == 1 and mapping.rhs == "<Plug>(MarkdownPlusFollowLink)" then
					vim.keymap.del("n", "gd", { buffer = args.buf })
				end
			end)
		end,
	})

	vim.keymap.set("n", "gi", function()
		vim.lsp.buf.implementation()
	end, { desc = "LSP: Go to implementation" })
	vim.keymap.set("n", "gh", function()
		vim.lsp.buf.hover()
	end, { desc = "LSP: Hover documentation" })
	vim.keymap.set("n", "gD", function()
		vim.diagnostic.open_float()
	end, { desc = "LSP: Open diagnostic float" })
	vim.keymap.set("n", "gr", function()
		vim.lsp.buf.references()
	end, { desc = "LSP: List references" })
	vim.keymap.set("n", "ga", function()
		vim.lsp.buf.code_action()
	end, { desc = "LSP: Code actions" })
	vim.keymap.set("n", "<leader>l", function()
		vim.lsp.inlay_hint.enable(not vim.lsp.inlay_hint.is_enabled())
	end, { desc = "LSP: Toggle inlay hints" })

	-- Jump
	vim.keymap.set({ "n", "x", "o" }, "<leader>s", require("jump").start, { desc = "Jump to visible text" })
	vim.keymap.set("n", "<leader>j", "<Cmd>TeamtypeJumpToCursor<CR>", { desc = "Teamtype: Jump to peer cursor" })

	-- Pi cleanup
	vim.keymap.set("n", "<leader>na", "<Cmd>Notes clean<CR>", { desc = "Notes: Clean this note with Pi" })
	vim.keymap.set("n", "<leader>nm", "<Cmd>Notes model<CR>", { desc = "Notes: Choose a Pi cleanup model" })
	vim.keymap.set(
		"x",
		"<leader>na",
		":Notes clean<CR>",
		{ silent = true, desc = "Notes: Clean selected lines with Pi" }
	)
end

return M
