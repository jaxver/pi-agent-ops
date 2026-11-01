// Maps bare pi module specifiers to local stubs so the extension can be
// unit-tested outside pi with `node --experimental-strip-types`.
import { register } from "node:module";
import { pathToFileURL } from "node:url";
register("./resolve-hook.mjs", import.meta.url);
