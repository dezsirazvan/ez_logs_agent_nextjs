// A module of Server Actions is any file whose first statement is the "use server" directive (after
// whitespace and comments), wherever it lives: apps keep them in actions/ folders, beside a route, or in
// feature folders (src/features/poll/actions.ts). Matched on the content, as Turbopack conditions allow;
// the loader decides with this same pattern (never its own parser), so the two never disagree. Turbopack
// evaluates it with Rust's regex, whose \s differs from JavaScript's (a byte-order mark): the spaces and
// the mark are spelled out (\uFEFF reads the same in both).
// A block comment is matched by the unambiguous /\*[^*]*\*+([^/*][^*]*\*+)*/ : a lazy [\s\S]*? let one
// comment stretch over the next one's end, and JavaScript then took exponential time on a file opening
// with a few dozen comments (the loader tests every file the catch-all matches).
// shortcut: "use server" must be the first statement; after another directive ("use strict"; "use server")
// the module is not wrapped, as Next would allow. Widen when an app reports one.
export const FILE_LEVEL_USE_SERVER = /^(?:[\uFEFF \t\r\n]|\/\/[^\n]*\n|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)*["']use server["']/;
