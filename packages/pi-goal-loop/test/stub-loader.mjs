const STUB = "data:text/javascript," + encodeURIComponent(
	"export class Box{constructor(){this.c=[]}addChild(x){this.c.push(x)}}export class Spacer{}export class Text{}",
);
export async function resolve(specifier, context, next) {
	if (specifier === "@mariozechner/pi-tui") return { url: STUB, shortCircuit: true };
	return next(specifier, context);
}
