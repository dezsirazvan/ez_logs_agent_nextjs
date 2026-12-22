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

// A file that may hold an inline Server Action: a function whose body opens with "use server" (a server
// component's `<form action={async () => { "use server"; … }}>`), wherever the component lives (app/ui/
// sidenav.tsx as much as a page.tsx). A cheap gate for Turbopack's content condition and the loader; the
// loader's parser decides which functions really open with the directive.
export const MAY_HOLD_USE_SERVER = /"use server"|'use server'/;
