import { pathToFileURL } from "node:url";
const DIR = new URL(".", import.meta.url);
const MAP = {
	"@earendil-works/pi-ai": new URL("stub-pi-ai.mjs", DIR),
	"@earendil-works/pi-coding-agent": new URL("stub-pi-agent.mjs", DIR),
	typebox: new URL("stub-typebox.mjs", DIR),
};
export async function resolve(specifier, context, next) {
	const hit = MAP[specifier];
	if (hit) return { url: pathToFileURL(hit.pathname).href, shortCircuit: true };
	return next(specifier, context);
}
