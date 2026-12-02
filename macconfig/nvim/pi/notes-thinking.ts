import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function notesThinking(pi: ExtensionAPI): void {
	pi.on("input", (_event, ctx) => {
		// Pi may raise "off" to a model's lowest supported thinking level.
		if (["off", "minimal", "low"].includes(ctx.thinkingLevel)) {
			return;
		}
		console.error(`This model requires ${ctx.thinkingLevel} thinking. Choose another with :Notes model.`);
		return { action: "handled" };
	});
}
