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
		dashboard_button("SPC n d", "󰃭", "Today's note", "<Cmd>Notes today<CR>"),
		dashboard_button("g", "", "Git", "<Cmd>Neogit<CR>"),
		dashboard_button("u", "", "Update plugins", "<Cmd>lua vim.pack.update()<CR>"),
		dashboard_button("q", "󰅚", "Quit", "<Cmd>qa<CR>"),
	}
end

function M.dashboard_notes_buttons()
	return {
		dashboard_button("SPC n R", "󰈙", "Review notes", "<Cmd>Notes review<CR>"),
		dashboard_button("SPC n S", "󰚩", "Ask Pi what to do next", "<Cmd>Notes suggest<CR>"),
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

function M.notes_time_picker(buf, close, select_time, override)
	local function options(description)
		return { buffer = buf, nowait = true, silent = true, desc = "Notes: " .. description }
	end
	vim.keymap.set("n", { "<Esc>", "q" }, close, options("Close time picker"))
	vim.keymap.set("n", "<CR>", select_time, options("Select time"))
	if override then
		vim.keymap.set("n", "o", override, options("Select time ignoring conflicts"))
	end
end

function M.notes_cleanup_preview(buf, discard, apply)
	vim.keymap.set("n", "q", discard, { buffer = buf, desc = "Notes: Discard Pi proposal" })
	vim.keymap.set("n", "<CR>", apply, { buffer = buf, desc = "Notes: Apply Pi proposal" })
end

function M.notes_link_picker(on_select)
	return function(prompt_buf, map)
		local actions = require("telescope.actions")
		actions.select_default:replace(function()
			local entry = require("telescope.actions.state").get_selected_entry()
			actions.close(prompt_buf)
			if entry then
				on_select(entry.value)
			end
		end)
		map({ "i", "n" }, "<CR>", actions.select_default, { desc = "Notes: Link to selected note" })
		return true
	end
end

function M.setup()
	-- Search the current global and buffer-local mappings without running them.
	vim.api.nvim_create_user_command("Keymaps", function()
		local actions = require("telescope.actions")
		require("telescope.builtin").keymaps(require("telescope.themes").get_dropdown({
			prompt_title = "Keymap Reference",
			layout_config = { width = 0.85 },
			modes = { "n", "x", "s", "o", "i", "c", "t", "l" },
			show_plug = false,
			filter = function(mapping)
				-- nvim-cmp installs its own mappings with a shared description.
				if mapping.desc == "cmp.utils.keymap.set_map" then
					mapping.desc = completion_descriptions[mapping.mode .. vim.keycode(mapping.lhs)] or mapping.desc
				end
				return true
			end,
			attach_mappings = function(_, map)
				actions.select_default:replace(actions.close)
				map({ "i", "n" }, "<CR>", actions.select_default, { desc = "Close keymap reference" })
				return true
			end,
		}))
	end, { desc = "Search the keymap reference" })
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
	vim.keymap.set("n", "gd", function()
		vim.lsp.buf.definition()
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

	-- Notes
	local notes = {
		{ "h", "home", "Open notes home" },
		{ "d", "today", "Open today's note" },
		{ "P", "pick-task", "Pick a task for today's priorities" },
		{ "k", "pick-time", "Pick a time block for today" },
		{ "w", "week", "Open this week's note" },
		{ "R", "review", "Review notes that need attention" },
		{ "S", "suggest", "Ask Pi what to do next" },
		{ "i", "inbox", "Open inbox" },
		{ "t", "tasks", "Open task list" },
		{ "T", "task", "Add a task" },
		{ "D", "due", "Set a due date" },
		{ "c", "capture", "Capture to inbox" },
		{ "n", "new", "Create a reference note" },
		{ "o", "topic", "Create or open a topic note" },
		{ "l", "link", "Link to an existing note" },
		{ "L", "link-new", "Link to a new topic note" },
		{ "b", "backlinks", "Find backlinks to this note" },
		{ "a", "clean", "Clean this note with Pi" },
		{ "m", "model", "Choose a Pi model" },
		{ "f", "files", "Find note files" },
		{ "r", "recent", "Find recently edited notes" },
		{ "s", "search", "Search note contents" },
		{ "p", "pending", "Find open tasks" },
	}
	for _, note in ipairs(notes) do
		local key, action, description = unpack(note)
		vim.keymap.set("n", "<leader>n" .. key, "<Cmd>Notes " .. action .. "<CR>", {
			desc = "Notes: " .. description,
		})
	end
	vim.keymap.set(
		"x",
		"<leader>na",
		":Notes clean<CR>",
		{ silent = true, desc = "Notes: Clean selected lines with Pi" }
	)
end

return M
