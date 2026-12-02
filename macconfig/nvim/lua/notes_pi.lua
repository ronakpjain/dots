local M = {}
local model_file = vim.fs.joinpath(vim.fn.stdpath("state"), "notes-cleanup-model")
local thinking_guard = vim.fs.joinpath(vim.fn.stdpath("config"), "pi", "notes-thinking.ts")

function M.command()
	local pi = vim.fn.exepath("pi")
	if pi == "" then
		vim.notify("Pi isn't on Neovim's PATH.", vim.log.levels.ERROR)
		return
	end
	return {
		pi,
		"--no-session",
		"--no-tools",
		"--no-extensions",
		"--no-mcp",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--no-approve",
	}
end

function M.selected_model()
	if vim.fn.filereadable(model_file) == 1 then
		local model = vim.fn.readfile(model_file, "", 1)[1]
		return model ~= "" and model or nil
	end
end

function M.save_model(model)
	local ok, status = pcall(function()
		vim.fn.mkdir(vim.fs.dirname(model_file), "p")
		return vim.fn.writefile({ model }, model_file)
	end)
	return ok and status == 0
end

function M.print_command(prompt)
	local command = M.command()
	if not command then
		return
	end
	vim.list_extend(
		command,
		{ "--print", "--thinking", "off", "--extension", thinking_guard, "--system-prompt", prompt }
	)
	local model = M.selected_model()
	if model then
		vim.list_extend(command, { "--model", model })
	end
	return command
end

return M
