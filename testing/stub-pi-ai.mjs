// Minimal stub of @earendil-works/pi-ai so extensions can be tested outside pi.
// Type.Object mirrors TypeBox's required-derivation: properties not wrapped in
// Type.Optional land in the schema's `required` array.
export const Type = new Proxy({}, {
	get: (_t, kind) => (arg, opts) => {
		const schema = { kind: String(kind), ...(arg && typeof arg === "object" ? { arg } : {}), ...(opts ?? {}) };
		if (kind === "Object" && arg && typeof arg === "object") {
			const required = Object.entries(arg)
				.filter(([, v]) => v && v.kind !== "Optional")
				.map(([k]) => k);
			if (required.length) schema.required = required;
		}
		return schema;
	},
});
export const StringEnum = (values, opts) => ({ type: "string", enum: values, ...(opts ?? {}) });
