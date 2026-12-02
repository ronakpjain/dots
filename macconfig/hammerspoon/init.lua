-- Simulate left click on Option+Space
local optionSpace = hs.hotkey.new({ "alt" }, "space", function()
	local pos = hs.mouse.getAbsolutePosition()
	hs.eventtap.event.newMouseEvent(hs.eventtap.event.types.leftMouseDown, pos):post()
	hs.timer.usleep(10000) -- slight delay
	hs.eventtap.event.newMouseEvent(hs.eventtap.event.types.leftMouseUp, pos):post()
end)

-- Enable the hotkey
optionSpace:enable()

local inbox = (os.getenv("NOTES_DIR") or os.getenv("HOME") .. "/notes") .. "/Inbox.md"
local draft = ""

local function append_to_inbox(text)
	local path = hs.fs.pathToAbsolute(inbox)
	if not path or hs.fs.attributes(path, "mode") ~= "file" then
		return nil, "Couldn't find Inbox.md."
	end
	local file, open_error = io.open(path, "a")
	if not file then
		return nil, open_error
	end
	local written, write_error = file:write("\n- " .. text .. "\n")
	local closed, close_error = file:close()
	return written and closed, write_error or close_error
end

local function capture_note()
	local button, text =
		hs.dialog.textPrompt("Quick note", "Save a thought to your Markdown inbox.", draft, "Save", "Cancel")
	if button ~= "Save" then
		return
	end

	text = text:gsub("[\r\n]+", " "):match("^%s*(.-)%s*$")
	if text == "" then
		return
	end

	local saved, err = append_to_inbox(text)
	if saved then
		draft = ""
		return "Captured in Inbox.md", 1.2
	end
	draft = text
	return (err or "Couldn't save to Inbox.md.") .. "\nOpen Quick Note again to retry.", 4
end

hs.hotkey.bind({ "ctrl", "alt", "cmd" }, "n", function()
	local previous_app = hs.application.frontmostApplication()
	hs.focus()
	local message, seconds = capture_note()
	if previous_app then
		previous_app:activate()
	end
	if message then
		hs.alert.show(message, seconds)
	end
end)
