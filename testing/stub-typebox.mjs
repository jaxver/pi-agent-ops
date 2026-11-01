// Minimal typebox stub: the extension only uses Type.Object/String/Number/Boolean/Optional at module scope.
const shape = (_schema, opts) => ({ type: "object", ...(opts ?? {}) });
export const Type = {
	Object: shape,
	String: (_opts) => ({ type: "string" }),
	Number: (_opts) => ({ type: "number" }),
	Boolean: (_opts) => ({ type: "boolean" }),
	Optional: (schema) => schema,
};
